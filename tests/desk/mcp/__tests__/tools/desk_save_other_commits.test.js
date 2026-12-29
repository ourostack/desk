// Another session's commit that lands while desk_save is working is never undone by the save (#4310).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { commitPaths, stagedEntries } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { mkTempDeskRoot } from "./_helpers.js"

const THEIRS = "base\ntheir line\n"

function git(root, args, options = {}) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", ...options })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

async function makeDesk() {
  const root = await mkTempDeskRoot()
  git(root, ["init", "-q"])
  git(root, ["config", "user.email", "t@example.com"])
  git(root, ["config", "user.name", "T"])
  await fs.mkdir(path.join(root, "notes"), { recursive: true })
  for (const name of ["a.md", "b.md"]) await fs.writeFile(path.join(root, "notes", name), "base\n")
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "seed"])
  return root
}

// Commits `text` at `file` without touching this checkout's own index or files, as a commit made from another checkout does.
function commitElsewhere(root, file, text) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "elsewhere-index") }
  const blob = git(root, ["hash-object", "-w", "--stdin"], { input: text })
  git(root, ["read-tree", "HEAD"], { env })
  git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`], { env })
  const commit = git(root, ["commit-tree", git(root, ["write-tree"], { env }), "-p", "HEAD", "-m", "theirs"])
  git(root, ["update-ref", "refs/heads/" + git(root, ["symbolic-ref", "--short", "HEAD"]), commit])
  return commit
}

const listsStaged = (args) => args.includes("--cached") && args.includes("--raw")
const readsIndex = (args) => args[2] === "ls-files" && args.includes("-s")

// Real Git, with one commit made elsewhere right after the `nth` call that `when` picks.
function raceAfter(when, nth, act) {
  let seen = 0
  const spawn = (command, args, options) => {
    const result = spawnSync(command, args, options)
    if (when(args) && (seen += 1) === nth) act()
    return result
  }
  return { spawn, raced: () => seen >= nth }
}

const CASES = {
  "an ordinary edit": { file: "notes/a.md", paths: ["notes/a.md"], change: (root) => fs.writeFile(path.join(root, "notes/a.md"), "base\nour line\n") },
  "a staged deletion": { file: "notes/a.md", paths: ["notes/a.md"], change: (root) => git(root, ["rm", "-q", "notes/a.md"]) },
  "a staged move": { file: "notes/a.md", paths: ["notes/a.md", "notes/moved.md"], change: (root) => git(root, ["mv", "notes/a.md", "notes/moved.md"]) },
  "a tidy's move": { file: "notes/a.md", paths: ["notes/a.md", "notes/moved.md"], tidy: true, change: (root) => git(root, ["mv", "notes/a.md", "notes/moved.md"]) },
}

for (const [name, { file, paths, tidy, change }] of Object.entries(CASES)) {
  const input = { paths, message: "ours", ...(tidy ? { tidy } : {}) }
  const readAt = tidy ? [readsIndex, 1] : [listsStaged, 2]

  test(`${name} never undoes a commit that landed after the staged files were read`, async () => {
    const root = await makeDesk()
    await change(root)
    let theirs = null
    const race = raceAfter(...readAt, () => { theirs = commitElsewhere(root, file, THEIRS) })
    const answer = await desk_save({ deskRoot: root, input, spawnGit: race.spawn, schedulePush: () => {} })
    assert.equal(race.raced(), true)
    assert.equal(git(root, ["rev-parse", "HEAD"]), theirs, "their commit is still the newest one")
    assert.equal(git(root, ["show", `HEAD:${file}`]), THEIRS.trim())
    assert.notEqual(answer.status, "committed")
    assert.match(answer.commit.reason, /another commit changed/u)
    const [read, again] = answer.commit.route_around.steps
    assert.match(git(root, read.argv.slice(3)), /^\+their line$/mu)
    assert.match(again.step, /desk_save call again/u)
  })

  test(`${name} is committed on top of a commit to another file`, async () => {
    const root = await makeDesk()
    await change(root)
    const race = raceAfter(...readAt, () => commitElsewhere(root, "notes/b.md", THEIRS))
    const answer = await desk_save({ deskRoot: root, input, spawnGit: race.spawn, schedulePush: () => {} })
    assert.equal(race.raced(), true)
    assert.equal(answer.status, "committed")
    assert.equal(git(root, ["show", "HEAD:notes/b.md"]), THEIRS.trim())
    assert.equal(git(root, ["log", "--format=%s"]), "ours\ntheirs\nseed")
    assert.equal(git(root, ["diff", "--cached", "--name-only", "HEAD", "--", ...paths]), "")
  })
}

// The commit Desk makes with real Git, raced from its own pre-commit hook.
for (const name of ["an ordinary edit", "a staged deletion", "a staged move"]) {
  const { file, paths, change } = CASES[name]
  test(`${name} never undoes a commit that landed while the repository's hook ran`, async () => {
    const root = await makeDesk()
    await change(root)
    await fs.writeFile(path.join(root, ".git/hooks/pre-commit"), `#!/bin/sh
[ -e .git/raced ] && exit 0
: > .git/raced
export GIT_INDEX_FILE=.git/elsewhere-index
git read-tree HEAD
blob=$(printf 'base\\ntheir line\\n' | git hash-object -w --stdin)
git update-index --add --cacheinfo "100644,$blob,${file}"
git update-ref HEAD "$(git commit-tree "$(git write-tree)" -p HEAD -m theirs)"
`, { mode: 0o755 })
    const answer = await desk_save({ deskRoot: root, input: { paths, message: "ours" }, schedulePush: () => {} })
    await fs.access(path.join(root, ".git/raced"))
    assert.equal(git(root, ["show", `HEAD:${file}`]), THEIRS.trim())
    assert.equal(git(root, ["log", "--format=%s"]), "theirs\nseed")
    assert.notEqual(answer.status, "committed")
    assert.match(answer.commit.route_around.steps[1].step, /desk_save call again/u)
  })
}

test("saving again with the other session's line taken in keeps both", async () => {
  const root = await makeDesk()
  const input = { paths: ["notes/a.md"], message: "ours" }
  await CASES["an ordinary edit"].change(root)
  const race = raceAfter(listsStaged, 2, () => commitElsewhere(root, "notes/a.md", THEIRS))
  await desk_save({ deskRoot: root, input, spawnGit: race.spawn, schedulePush: () => {} })
  await fs.writeFile(path.join(root, "notes/a.md"), `${THEIRS}our line\n`)
  const answer = await desk_save({ deskRoot: root, input, schedulePush: () => {} })
  assert.equal(answer.status, "committed")
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base\ntheir line\nour line")
})

test("a save whose text another session has already committed is not told that its files were changed", async () => {
  const root = await makeDesk()
  await fs.writeFile(path.join(root, "notes/a.md"), THEIRS)
  git(root, ["add", "notes/a.md"])
  const staged = stagedEntries(root, ["notes/a.md"], spawnSync)
  commitElsewhere(root, "notes/a.md", THEIRS)
  const answer = commitPaths(root, ["notes/a.md"], "ours", spawnSync, undefined, { saves: { files: ["notes/a.md"], staged, listing: ["notes/a.md"], folders: [] } })
  assert.match(answer.stderr, /nothing to commit: HEAD already holds these paths/u)
})
