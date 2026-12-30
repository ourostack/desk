// Another session's commit that lands while desk_save is working is never undone by the save (#4310).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, rmSync, writeFileSync } from "node:fs"
import childProcess, { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { syncBuiltinESMExports } from "node:module"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { commitIndexPaths, commitPaths, indexEntries, stagedEntries } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { removeTree } from "../_remove_tree.js"

const THEIRS = "base\ntheir line\n"
const realSpawn = childProcess.spawnSync

function git(root, args, options = {}) {
  const result = realSpawn("git", ["-C", root, ...args], { encoding: "utf8", ...options })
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
// The same commit, made in this checkout by another session.
const commitHere = (root, ...steps) => [...steps, ["commit", "-q", "-m", "theirs"]].every((args) => realSpawn("git", ["-C", root, ...args], { encoding: "utf8" }).status === 0)
const buildsCommit = (args) => args.includes("read-tree")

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

const stepSaying = (steps, words) => steps.find(({ step }) => words.test(step))

// Every module's own `spawnSync` runs `act` right after the `nth` Git process of `save` (or after each of several), so the save still takes the path it takes with real Git.
async function saveWhile(nth, act, save) {
  let seen = 0
  childProcess.spawnSync = (command, args, options) => {
    const result = realSpawn(command, args, options)
    if (command === "git" && [nth].flat().includes(seen += 1)) act(seen)
    return result
  }
  syncBuiltinESMExports()
  try {
    return { answer: await save(), raced: seen >= Math.max(...[nth].flat()) }
  } finally {
    childProcess.spawnSync = realSpawn
    syncBuiltinESMExports()
  }
}

const save = (root, input) => desk_save({ deskRoot: root, input: { message: "ours", ...input }, schedulePush: () => {} })

const CASES = {
  "an ordinary edit": { file: "notes/a.md", paths: ["notes/a.md"], change: (root) => fs.writeFile(path.join(root, "notes/a.md"), "base\nour line\n") },
  "a staged deletion": { file: "notes/a.md", paths: ["notes/a.md"], change: (root) => git(root, ["rm", "-q", "notes/a.md"]) },
  "a staged move": { file: "notes/a.md", paths: ["notes/a.md", "notes/moved.md"], change: (root) => git(root, ["mv", "notes/a.md", "notes/moved.md"]) },
  "a tidy's move": { file: "notes/a.md", paths: ["notes/a.md", "notes/moved.md"], tidy: true, change: (root) => git(root, ["mv", "notes/a.md", "notes/moved.md"]) },
}

for (const [name, { file, paths, tidy, change }] of Object.entries(CASES)) {
  const input = { paths, message: "ours", ...(tidy ? { tidy } : {}) }
  const readAt = tidy ? [buildsCommit, 1] : [listsStaged, 2]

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
    const { steps } = answer.commit.route_around
    assert.match(git(root, steps[0].argv.slice(3)), /^\+their line$/mu)
    assert.ok(stepSaying(steps, /desk_save call again/u))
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
    assert.ok(stepSaying(answer.commit.route_around.steps, /desk_save call again/u))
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
  const base = git(root, ["rev-parse", "HEAD"])
  commitElsewhere(root, "notes/a.md", THEIRS)
  const answer = commitPaths(root, ["notes/a.md"], "ours", spawnSync, undefined, { saves: { files: ["notes/a.md"], staged, base, listing: ["notes/a.md"], folders: [] } })
  assert.match(answer.stderr, /nothing to commit: HEAD already holds these paths/u)
})

const FULL = {
  "an edit": { ...CASES["an ordinary edit"] },
  "`files`": { file: "notes/a.md", files: [{ path: "notes/a.md", content: "base\nour line\n" }], change: () => {} },
  "an unstaged deletion": { file: "notes/a.md", paths: ["notes/a.md"], change: (root) => fs.rm(path.join(root, "notes/a.md")) },
  "a move": CASES["a staged move"],
  "a folder": { file: "notes/a.md", paths: ["notes"], change: CASES["an ordinary edit"].change },
  "a tidy": CASES["a tidy's move"],
  "a file name Git reads as a pattern": { file: "notes/[x].md", paths: ["notes/[x].md"], change: (root) => fs.writeFile(path.join(root, "notes/[x].md"), "base\nour line\n") },
}
const inputOf = ({ paths, files, tidy }) => ({ ...(paths ? { paths } : {}), ...(files ? { files } : {}), ...(tidy ? { tidy } : {}) })
const SEED = { "notes/a.md": "base\n", "notes/b.md": "base\n", "notes/[x].md": "base\n" }
// Starting Git is slow on Windows, so every fourth place is tried there.
const STRIDE = process.platform === "win32" ? 4 : 1

async function deskHolding(files) {
  const root = await mkTempDeskRoot()
  git(root, ["init", "-q"])
  for (const [key, value] of [["user.email", "t@example.com"], ["user.name", "T"], ["core.autocrlf", "false"]]) git(root, ["config", key, value])
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await fs.writeFile(path.join(root, file), text)
  }
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "seed"])
  return root
}

// A desk and the commit another session is about to land on it, ready as an object so that landing it is one Git call.
async function withTheirs(file, files = SEED) {
  const root = await deskHolding(files)
  const seed = git(root, ["rev-parse", "HEAD"])
  const theirs = commitElsewhere(root, file, THEIRS)
  git(root, ["update-ref", "HEAD", seed, theirs])
  return { root, seed, theirs, land: () => realSpawn("git", ["-C", root, "update-ref", "HEAD", theirs, seed], { encoding: "utf8" }).status === 0 }
}

for (const [name, spec] of Object.entries(FULL)) {
  const skip = process.platform === "win32" && name.includes("pattern") ? "Windows has no such file names" : false
  for (const [what, other] of [["the same file", spec.file], ["another file", "notes/b.md"]]) {
    test(`a commit to ${what} landing after any one of the Git calls that save ${name} is kept`, { skip }, async () => {
      const files = process.platform === "win32" ? { "notes/a.md": "base\n", "notes/b.md": "base\n" } : SEED
      let places = 0
      for (let nth = 1; nth < 200; nth += STRIDE) {
        const { root, theirs, land } = await withTheirs(other, files)
        await spec.change(root)
        let landed = false
        const { answer, raced } = await saveWhile(nth, () => { landed = land() }, () => save(root, inputOf(spec)))
        if (!raced) break
        if (!landed) {
          assert.equal(git(root, ["log", "--format=%s"]), "ours\nseed", `after Git call ${nth}`)
          assert.equal(answer.status, "committed", `after Git call ${nth}`)
          break
        }
        places += 1
        const said = `after Git call ${nth}: ${JSON.stringify(answer)}`
        assert.equal(git(root, ["show", `HEAD:${other}`]), THEIRS.trim(), said)
        if (what === "another file") {
          assert.equal(answer.status, "committed", said)
          assert.equal(git(root, ["log", "--format=%s"]), "ours\ntheirs\nseed", said)
        } else {
          assert.equal(git(root, ["rev-parse", "HEAD"]), theirs, said)
          assert.equal(answer.status, "commit_failed", said)
          assert.match(answer.commit.reason, /another commit changed .* so nothing was committed/u, said)
          assert.match(answer.next, /another commit changed/u, said)
          assert.ok(stepSaying(answer.commit.route_around.steps, /desk_save call again/u), said)
        }
        await removeTree(root)
      }
      assert.ok(places > 2, `only ${places} places were tried`)
    })
  }
}

// Lands the other commit in the middle of a save, on whichever path the save takes.
async function beatenSave(root, input, act) {
  const { answer } = await saveWhile(3, act, () => save(root, input))
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  return answer.commit.route_around.steps
}

for (const name of ["an unstaged deletion", "a move", "a tidy", "an edit"]) {
  const spec = FULL[name]
  test(`after another commit wins against ${name}, keeping the other version leaves nothing staged`, async () => {
    const { root, land } = await withTheirs(spec.file)
    await spec.change(root)
    const steps = await beatenSave(root, inputOf(spec), land)
    const keep = stepSaying(steps, /keep the other version/u)
    git(root, keep.argv.slice(3))
    assert.equal(await fs.readFile(path.join(root, spec.file), "utf8"), THEIRS)
    assert.equal(git(root, ["status", "--porcelain"]).replace(/^\?\? .*$/gmu, "").trim(), "")
  })

  test(`after another commit wins against ${name}, saving again still finishes it`, async () => {
    const { root, land } = await withTheirs(spec.file)
    await spec.change(root)
    await beatenSave(root, inputOf(spec), land)
    const answer = await save(root, inputOf(spec))
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(git(root, ["log", "--format=%s", "-n", "2"]).split("\n")[1], "theirs")
  })
}

test("the steps show every commit that changed the file since the save began", async () => {
  const { root, land } = await withTheirs("notes/a.md")
  await FULL["an edit"].change(root)
  const steps = await beatenSave(root, { paths: ["notes/a.md"] }, () => { land(); commitElsewhere(root, "notes/a.md", `${THEIRS}their second line\n`) })
  const shown = git(root, steps[0].argv.slice(3))
  assert.match(shown, /^\+their line$/mu)
  assert.match(shown, /^\+their second line$/mu)
})

test("`files` saved with an `expected_hash` is told the hash to pass next time", async () => {
  const hash = (text) => createHash("sha256").update(text).digest("hex")
  const { root, land } = await withTheirs("notes/a.md")
  const files = [{ path: "notes/a.md", content: "base\nour line\n", expected_hash: hash("base\n") }]
  const steps = await beatenSave(root, { files }, land)
  const again = stepSaying(steps, /desk_save call again/u).step
  const told = /notes\/a\.md ([0-9a-f]{64})/u.exec(again)?.[1]
  assert.equal(told, hash(await fs.readFile(path.join(root, "notes/a.md"))))
  const answer = await save(root, { files: [{ path: "notes/a.md", content: `${THEIRS}our line\n`, expected_hash: told }] })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base\ntheir line\nour line")
})

for (const [name, input] of [["an edit", { paths: ["notes/a.md"] }], ["`files`", { files: FULL["`files`"].files }]]) {
  test(`${name} beaten by an ordinary commit in the same checkout is told that its own text is gone from disk`, async () => {
    let told = false
    for (let nth = 1; nth < 60; nth += STRIDE) {
      const root = await deskHolding({ "notes/a.md": "base\n" })
      await FULL["an edit"].change(root)
      let landed = false
      const { answer, raced } = await saveWhile(nth, () => {
        if (git(root, ["log", "--format=%s"]) !== "seed") return
        writeFileSync(path.join(root, "notes/a.md"), THEIRS)
        landed = [["add", "notes/a.md"], ["commit", "-q", "-m", "theirs"]].every((args) => realSpawn("git", ["-C", root, ...args]).status === 0)
      }, () => save(root, input))
      if (!raced || !landed) break
      const said = `after Git call ${nth}: ${JSON.stringify(answer)}`
      // Written before Desk reads the file, their text is all it finds. Before it has read HEAD, it can't know that another commit put it there.
      if (answer.status === "nothing_to_commit") {
        if (told || nth > 8) assert.match(answer.desk_note ?? "", /Another commit changed notes\/a\.md after this save began.*make it again and save/u, said)
        told ||= answer.desk_note !== undefined
        continue
      }
      assert.equal(git(root, ["show", "HEAD:notes/a.md"]), THEIRS.trim(), said)
      assert.equal(answer.status, "commit_failed", said)
      if ((await fs.readFile(path.join(root, "notes/a.md"), "utf8")) === THEIRS) {
        assert.ok(stepSaying(answer.commit.route_around.steps, /no longer holds|has changed on disk/u), said)
      }
    }
  })
}

test("a file edited again during the save commits the version Desk read and keeps the later edit", async () => {
  const root = await makeDesk()
  await FULL["an edit"].change(root)
  await fs.writeFile(path.join(root, ".git/hooks/pre-commit"), "#!/bin/sh\nprintf 'typed later\\n' >> notes/a.md\n", { mode: 0o755 })
  const answer = await save(root, { paths: ["notes/a.md"] })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base\nour line")
  assert.match(await fs.readFile(path.join(root, "notes/a.md"), "utf8"), /typed later/u)
})

for (const [name, spec] of [["deletion", CASES["a staged deletion"]], ["move", CASES["a staged move"]]]) {
  test(`a ${name} still commits when the pre-commit hook stages a file of its own`, async () => {
    const root = await makeDesk()
    await spec.change(root)
    await fs.writeFile(path.join(root, ".git/hooks/pre-commit"), "#!/bin/sh\necho made > made.txt\ngit add made.txt\n", { mode: 0o755 })
    const answer = await save(root, { paths: spec.paths })
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(git(root, ["show", "HEAD:made.txt"]), "made")
    assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", "notes/a.md"]), "")
  })
}

test("a deletion still commits, with its hooks run, on a Git that has no `git hook run`", { skip: process.platform === "win32" ? "the stand-in for an old Git is a shell script" : false }, async () => {
  const root = await makeDesk()
  await CASES["a staged deletion"].change(root)
  await fs.writeFile(path.join(root, ".git/hooks/pre-commit"), "#!/bin/sh\n: > .git/hook-ran\n", { mode: 0o755 })
  const real = realSpawn("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  const bin = await fs.mkdtemp(path.join(root, ".git", "old-"))
  await fs.writeFile(path.join(bin, "git"), `#!/bin/sh\nfor word in "$@"; do\n  [ "$word" = hook ] && { echo "git: 'hook' is not a git command. See 'git --help'." >&2; exit 1; }\ndone\nexec "${real}" "$@"\n`, { mode: 0o755 })
  const before = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${before}`
  try {
    const answer = await save(root, { paths: ["notes/a.md"] })
    assert.equal(answer.status, "committed", JSON.stringify(answer))
  } finally {
    process.env.PATH = before
  }
  await fs.access(path.join(root, ".git/hook-ran"))
})

test("a folder with a file left out keeps another session's commit to a file it does save", async () => {
  const { root, theirs, land } = await withTheirs("notes/a.md")
  await FULL["an edit"].change(root)
  await fs.writeFile(path.join(root, "notes/b.md"), "left out\n")
  await beatenSave(root, { paths: ["notes", ":!notes/b.md"] }, land)
  assert.equal(git(root, ["rev-parse", "HEAD"]), theirs)
  assert.equal(await fs.readFile(path.join(root, "notes/b.md"), "utf8"), "left out\n")
})

test("a desk inside a bigger repository keeps the other commit, and its steps work there", async () => {
  const { root, theirs, land } = await withTheirs("desk/notes/a.md", { "desk/notes/a.md": "base\n" })
  const desk = path.join(root, "desk")
  await FULL["an edit"].change(desk)
  const steps = await beatenSave(desk, { paths: ["notes/a.md"] }, land)
  assert.equal(git(root, ["rev-parse", "HEAD"]), theirs)
  assert.match(git(desk, steps[0].argv.slice(3)), /^\+their line$/mu)
  git(desk, stepSaying(steps, /keep the other version/u).argv.slice(3))
  assert.equal(await fs.readFile(path.join(desk, "notes/a.md"), "utf8"), THEIRS)
})

test("the first commit of a repository, made by another session during a save, is kept", async () => {
  const { root, seed, theirs } = await withTheirs("notes/a.md", { "notes/a.md": "base\n" })
  git(root, ["update-ref", "-d", "HEAD", seed])
  await FULL["an edit"].change(root)
  const steps = await beatenSave(root, { paths: ["notes/a.md"] }, () => git(root, ["update-ref", "HEAD", theirs]))
  assert.equal(git(root, ["rev-parse", "HEAD"]), theirs)
  assert.match(git(root, steps[0].argv.slice(3)), /their line/u)
})

test("more files than one command line holds are saved, and never over another session's commit", async () => {
  const count = process.platform === "win32" ? 300 : 2600
  const name = (i) => `notes/${"long-".repeat(28)}${i}.md`
  const root = await deskHolding(Object.fromEntries(Array.from({ length: count }, (_, i) => [name(i), "base\n"])))
  const edit = () => Promise.all(Array.from({ length: count }, (_, i) => fs.writeFile(path.join(root, name(i)), "ours\n")))
  await edit()
  let theirs = null
  await beatenSave(root, { paths: ["notes"] }, () => { theirs = commitElsewhere(root, name(7), THEIRS) })
  assert.equal(git(root, ["rev-parse", "HEAD"]), theirs)
  const answer = await save(root, { paths: ["notes"] })
  assert.equal(answer.status, "committed", JSON.stringify(answer).slice(0, 2000))
  assert.equal(git(root, ["diff", "--name-only", "HEAD~1", "HEAD"]).split("\n").length, count)
})

// Lands one commit made elsewhere that writes `files` (null deletes one).
function landElsewhere(root, files) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "elsewhere-index") }
  git(root, ["read-tree", "HEAD"], { env })
  for (const [file, text] of Object.entries(files)) {
    if (text === null) git(root, ["update-index", "--force-remove", file], { env })
    else git(root, ["update-index", "--add", "--replace", "--cacheinfo", `100644,${git(root, ["hash-object", "-w", "--stdin"], { input: text })},${file}`], { env })
  }
  git(root, ["update-ref", "HEAD", git(root, ["commit-tree", git(root, ["write-tree"], { env }), "-p", "HEAD", "-m", "theirs"])])
}

const runStep = (root, step) => step?.argv && git(root, step.argv.slice(3))

for (const [name, paths] of [["a folder", ["notes"]], ["a list", ["notes/a.md", "notes/b.md", "notes/new.md", "notes/old.md"]], ["a folder with an exclusion", ["notes", ":!notes/x.md"]]]) {
  test(`following the steps for ${name} keeps their changes to files the caller didn't edit`, async () => {
    const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n", "notes/old.md": "base\n", "notes/x.md": "base\n" })
    await FULL["an edit"].change(root)
    const steps = await beatenSave(root, { paths }, () => landElsewhere(root, { "notes/a.md": THEIRS, "notes/b.md": THEIRS, "notes/new.md": "new\n", "notes/old.md": null }))
    runStep(root, stepSaying(steps, /run this first/u))
    await fs.writeFile(path.join(root, "notes/a.md"), `${THEIRS}our line\n`)
    const answer = await save(root, { paths: paths.filter((file) => file !== "notes/old.md") })
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base\ntheir line\nour line")
    assert.equal(git(root, ["show", "HEAD:notes/b.md"]), THEIRS.trim())
    assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", "notes/"]), "notes/a.md\nnotes/b.md\nnotes/new.md\nnotes/x.md")
  })
}

test("the steps never restore a file the caller edited too", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
  const files = [{ path: "notes/a.md", content: "base\nour line\n" }]
  await fs.writeFile(path.join(root, "notes/b.md"), "base\nour b\n")
  const steps = await beatenSave(root, { files, paths: ["notes"] }, () => landElsewhere(root, { "notes/a.md": THEIRS, "notes/b.md": THEIRS }))
  assert.equal(stepSaying(steps, /run this first/u), undefined)
  assert.match(steps[0].argv.join(" "), /notes\/b\.md/u)
})

for (const when of ["before", "during"]) {
  test(`an archive doesn't bring back a file another commit deleted ${when} its commit`, async () => {
    const root = await deskHolding({ "t/x.md": "base\n", "notes/b.md": "base\n" })
    const head = git(root, ["rev-parse", "HEAD"])
    git(root, ["mv", "t/x.md", "t/y.md"])
    const paths = ["t/x.md", "t/y.md"]
    const land = () => landElsewhere(root, { "t/x.md": null })
    if (when === "before") land()
    else await fs.writeFile(path.join(root, ".git/hooks/pre-commit"), "#!/bin/sh\nexport GIT_INDEX_FILE=.git/elsewhere-index\ngit read-tree HEAD && git update-index --force-remove t/x.md && git update-ref HEAD \"$(git commit-tree \"$(git write-tree)\" -p HEAD -m theirs)\"\n", { mode: 0o755 })
    const answer = commitIndexPaths(root, paths, indexEntries(root, paths, spawnSync), "archive", spawnSync, undefined, { head })
    assert.equal(answer.ok, false)
    assert.equal(answer.overtaken, true)
    assert.equal(git(root, ["log", "--format=%s"]), "theirs\nseed")
  })
}

test("an archive raced only by another file still commits", async () => {
  const root = await deskHolding({ "t/x.md": "base\n", "notes/b.md": "base\n" })
  const head = git(root, ["rev-parse", "HEAD"])
  git(root, ["mv", "t/x.md", "t/y.md"])
  landElsewhere(root, { "notes/b.md": null })
  const paths = ["t/x.md", "t/y.md"]
  assert.equal(commitIndexPaths(root, paths, indexEntries(root, paths, spawnSync), "archive", spawnSync, undefined, { head }).ok, true)
  assert.equal(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]), "t/y.md")
})

for (const [name, spec] of [["deletion", CASES["a staged deletion"]], ["move", CASES["a staged move"]]]) {
  test(`a ${name} keeps their commit when the hook stages every changed file`, async () => {
    const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n", "notes/c.md": "base\n", "notes/old.md": "base\n" })
    await spec.change(root)
    await fs.writeFile(path.join(root, "notes/c.md"), "formatted\n")
    await fs.writeFile(path.join(root, ".git/hooks/pre-commit"), "#!/bin/sh\ngit add -u\n", { mode: 0o755 })
    const { answer } = await saveWhile(3, () => landElsewhere(root, { "notes/b.md": THEIRS, "notes/old.md": null, "notes/new.md": "new\n" }), () => save(root, { paths: spec.paths }))
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(git(root, ["show", "HEAD:notes/b.md"]), THEIRS.trim())
    assert.equal(git(root, ["show", "HEAD:notes/new.md"]), "new")
    assert.equal(git(root, ["show", "HEAD:notes/c.md"]), "formatted")
    assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", "notes/a.md", "notes/old.md"]), "")
  })
}

for (const [name, input] of [["`paths`", { paths: ["notes/a.md"] }], ["`files`", { files: FULL["`files`"].files }], ["a tidy", { paths: ["notes/a.md"], tidy: true }], ["a tidy of two files", { paths: ["notes/a.md", "notes/b.md"], tidy: true }]]) {
  for (const [what, act] of [["deletes", (root) => commitHere(root, ["rm", "-q", "-f", "notes/a.md"])], ["replaces", (root) => { writeFileSync(path.join(root, "notes/a.md"), THEIRS); return commitHere(root, ["add", "notes/a.md"]) }]]) {
    test(`${name} whose file another session here ${what} is told so whenever its text is lost`, async () => {
      for (let nth = 1; nth < 80; nth += STRIDE) {
        const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
        await fs.writeFile(path.join(root, "notes/a.md"), "base\nour line\n")
        if (input.paths?.includes("notes/b.md")) await fs.writeFile(path.join(root, "notes/b.md"), "base\nour b\n")
        let landed = false
        const { answer, raced } = await saveWhile(nth, () => {
          if (git(root, ["log", "--format=%s"]) !== "seed") return
          landed = act(root)
        }, () => save(root, input)).catch((error) => ({ answer: { thrown: String(error.message) }, raced: true }))
        if (!raced || !landed) break
        const disk = await fs.readFile(path.join(root, "notes/a.md"), "utf8").catch(() => "")
        const head = realSpawn("git", ["-C", root, "log", "-p", "--format=%s", "--", "notes/a.md"], { encoding: "utf8" }).stdout
        // Before Desk has read HEAD it can't know that another commit did this.
        if (nth <= 2 || disk.includes("our line") || head.includes("our line")) continue
        assert.match(JSON.stringify([answer.desk_note, answer.commit?.reason]), /nother commit changed [^"]*notes\/a\.md/u, `after Git call ${nth}: ${JSON.stringify(answer)}`)
      }
    })
  }
}

const TWO = { paths: ["notes/a.md", "notes/b.md"] }
for (const [name, input] of [["`paths`", TWO], ["a tidy", { ...TWO, tidy: true }], ["a folder", { paths: ["notes"] }], ["`files` and `paths`", { paths: ["notes/a.md"], files: [{ path: "notes/b.md", content: "base\nour b\n" }] }]]) {
  for (const [what, act] of [["deletes", ["rm", "-q", "-f", "notes/a.md"]], ["replaces", ["add", "notes/a.md"]]]) {
    test(`${name} stopped by one file still names the one another session here ${what}, and its steps keep the caller's text`, async () => {
      for (let nth = 1; nth < 80; nth += STRIDE) {
        const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
        await fs.writeFile(path.join(root, "notes/a.md"), "base\nour line\n")
        await fs.writeFile(path.join(root, "notes/b.md"), "base\nour b\n")
        git(root, ["add", "notes/b.md"])
        let landed = false
        const { answer, raced } = await saveWhile(nth, () => {
          if (git(root, ["log", "--format=%s"]) !== "seed") return
          if (what === "replaces") writeFileSync(path.join(root, "notes/a.md"), THEIRS)
          landed = [act, ["commit", "-q", "-m", "theirs", "--", "notes/a.md"]].every((args) => realSpawn("git", ["-C", root, ...args]).status === 0)
          if (landed) commitElsewhere(root, "notes/b.md", THEIRS)
        }, () => save(root, input))
        if (!raced || !landed) break
        const said = `after Git call ${nth}: ${JSON.stringify(answer)}`
        const disk = await fs.readFile(path.join(root, "notes/a.md"), "utf8").catch(() => "")
        const head = git(root, ["log", "-p", "--format=%s", "--", "notes/a.md"])
        if (nth > 2 && !disk.includes("our line") && !head.includes("our line")) assert.match(JSON.stringify([answer.desk_note, answer.commit?.reason]), /nother commit changed [^"]*notes\/a\.md/u, said)
        const first = stepSaying(answer.commit?.route_around?.steps ?? [], /run this first/u)
        if (first) runStep(root, first)
        assert.match(await fs.readFile(path.join(root, "notes/b.md"), "utf8"), /our b/u, said)
      }
    })
  }
}

test("a tidy in a desk inside a bigger repository names only a file another commit replaced", async () => {
  for (const [file, named] of [["other.txt", false], ["desk/notes/a.md", true]]) {
    const root = await deskHolding({ "desk/notes/a.md": "base\n", "other.txt": "base\n" })
    await fs.writeFile(path.join(root, "desk/notes/a.md"), "base\nour line\n")
    const race = raceAfter(listsStaged, 1, () => {
      writeFileSync(path.join(root, file), THEIRS)
      git(root, ["add", file])
      git(root, ["commit", "-q", "-m", "theirs", "--", file])
    })
    const answer = await desk_save({ deskRoot: path.join(root, "desk"), input: { paths: ["notes/a.md"], message: "ours", tidy: true }, spawnGit: race.spawn, schedulePush: () => {} })
    assert.equal(race.raced(), true)
    assert.equal(/Another commit changed notes\/a\.md/u.test(answer.desk_note ?? ""), named, JSON.stringify(answer))
  }
})

test("a tidy's move in a desk inside a bigger repository keeps a commit that landed after the staged files were read", async () => {
  for (const [file, stopped] of [["other.txt", false], ["desk/notes/a.md", true]]) {
    const root = await deskHolding({ "desk/notes/a.md": "base\n", "other.txt": "base\n" })
    git(root, ["mv", "desk/notes/a.md", "desk/notes/moved.md"])
    let theirs = null
    const race = raceAfter(buildsCommit, 1, () => { theirs = commitElsewhere(root, file, THEIRS) })
    const answer = await desk_save({ deskRoot: path.join(root, "desk"), input: { paths: ["notes/a.md", "notes/moved.md"], message: "ours", tidy: true }, spawnGit: race.spawn, schedulePush: () => {} })
    assert.equal(race.raced(), true)
    assert.equal(answer.status, stopped ? "commit_failed" : "committed", JSON.stringify(answer))
    assert.equal(git(root, ["show", `HEAD:${file}`]), THEIRS.trim())
    if (stopped) {
      assert.equal(git(root, ["rev-parse", "HEAD"]), theirs)
      assert.deepEqual(answer.commit.route_around.overtaken, ["notes/a.md"])
    } else assert.equal(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]), "desk/notes/moved.md\nother.txt")
  }
})

for (const [moment, when] of Object.entries({
  "before the staged files are read": [listsStaged, 1],
  "while they are read": [listsStaged, 2],
  "after they were read": [buildsCommit, 1],
})) test(`a tidy deletion still commits when another session here commits a similar file ${moment}`, async () => {
  const text = "one\ntwo\nthree\nfour\nfive\nsix\n"
  const root = await deskHolding({ "notes/a.md": text, "notes/b.md": "base\n" })
  git(root, ["rm", "-q", "--cached", "notes/a.md"])
  await fs.rm(path.join(root, "notes/a.md"))
  let landed = false
  const race = raceAfter(...when, () => {
    writeFileSync(path.join(root, "notes/c.md"), `${text}seven\n`)
    landed = ["add notes/c.md", "commit -q -m theirs -- notes/c.md"].every((args) => realSpawn("git", ["-C", root, ...args.split(" ")]).status === 0)
  })
  const answer = await desk_save({ deskRoot: root, input: { paths: ["notes/a.md"], message: "ours", tidy: true }, spawnGit: race.spawn, schedulePush: () => {} })
  assert.equal(landed, true)
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", "notes/"]), "notes/b.md\nnotes/c.md")
})

test("a save that finishes a revert closes it, and the next edit saves", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n" })
  await fs.writeFile(path.join(root, "notes/added.md"), "added\n")
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "add"])
  git(root, ["revert", "--no-commit", "HEAD"])
  const hook = path.join(root, ".git/hooks/pre-commit")
  await fs.writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  assert.equal((await save(root, { paths: ["notes/added.md"] })).status, "commit_failed")
  await fs.access(path.join(root, ".git/REVERT_HEAD"))
  await fs.rm(hook)
  assert.equal((await save(root, { paths: ["notes/added.md"] })).status, "committed")
  await FULL["an edit"].change(root)
  const answer = await save(root, { paths: ["notes/a.md"] })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
})

test("a save that finishes one revert of several leaves none of its message, and the rest still finish", async () => {
  const root = await deskHolding({ "notes/a.md": "1\n", "notes/b.md": "base\n" })
  for (const [text, extra] of [["2\n"], ["3\n", "added\n"], ["4\n"]]) {
    await fs.writeFile(path.join(root, "notes/a.md"), text)
    if (extra) await fs.writeFile(path.join(root, "notes/added.md"), extra)
    git(root, ["add", "-A"])
    git(root, ["commit", "-q", "-m", `to ${text.trim()}`])
  }
  assert.notEqual(realSpawn("git", ["-C", root, "revert", "--no-edit", "HEAD~1", "HEAD~2"]).status, 0)
  await fs.writeFile(path.join(root, "notes/a.md"), "2\n")
  git(root, ["add", "notes/a.md"])
  const answer = await save(root, { paths: ["notes/a.md", "notes/added.md"] })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual((await fs.readdir(path.join(root, ".git"))).filter((name) => /^(?:MERGE_|AUTO_MERGE|REVERT_HEAD)/u.test(name)), [])
  git(root, ["-c", "core.editor=true", "revert", "--continue"])
  assert.equal(await fs.readFile(path.join(root, "notes/a.md"), "utf8"), "1\n")
  await fs.writeFile(path.join(root, "notes/b.md"), "base\nour b\n")
  assert.equal((await save(root, { paths: ["notes/b.md"] })).status, "committed")
})

test("a staged deletion commits while a `git am` waits, and leaves it waiting", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
  const patch = path.join(root, ".git/bad.patch")
  await fs.writeFile(patch, "From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001\nFrom: T <t@example.com>\nDate: Mon, 1 Jan 2024 00:00:00 +0000\nSubject: [PATCH] x\n\n---\n notes/b.md | 2 +-\n\ndiff --git a/notes/b.md b/notes/b.md\n--- a/notes/b.md\n+++ b/notes/b.md\n@@ -1 +1 @@\n-not there\n+x\n-- \n2.0\n")
  assert.notEqual(realSpawn("git", ["-C", root, "am", patch]).status, 0)
  git(root, ["rm", "-q", "notes/a.md"])
  const answer = await save(root, { paths: ["notes/a.md"] })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  await fs.access(path.join(root, ".git/rebase-apply"))
})

for (const [ours, theirs] of [["foo/bar.md", "foo"], ["foo", "foo/bar.md"]]) {
  test(`saving a new ${ours} when another commit added ${theirs} gives steps that finish`, async () => {
    const root = await deskHolding({ "notes/a.md": "base\n" })
    await fs.mkdir(path.dirname(path.join(root, ours)), { recursive: true })
    await fs.writeFile(path.join(root, ours), "ours\n")
    const steps = await beatenSave(root, { paths: [ours] }, () => landElsewhere(root, { [theirs]: "theirs\n" }))
    assert.ok(stepSaying(steps, new RegExp(`Another commit added ${theirs},`, "u")))
    assert.equal(stepSaying(steps, /put their change into your version/u), undefined)
    await fs.rename(path.join(root, ours), path.join(root, "ours.md"))
    runStep(root, stepSaying(steps, /to take their version/u))
    const answer = await save(root, { paths: ["ours.md"] })
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(git(root, ["show", `HEAD:${theirs}`]), "theirs")
    assert.equal(git(root, ["show", "HEAD:ours.md"]), "ours")
    assert.equal(git(root, ["status", "--porcelain"]), "")
  })
}

const write = (root, files) => { for (const [file, text] of Object.entries(files)) writeFileSync(path.join(root, file), text) }
const onDisk = (root, file) => fs.readFile(path.join(root, file), "utf8").catch(() => null)
const stepsOf = (answer) => answer.commit?.route_around?.steps ?? []
const names = (answer, file) => JSON.stringify([answer.desk_note, answer.commit?.reason]).includes(file)
// Tries `act` after each Git call of the save once Desk has read HEAD, each time on a new desk, and hands `check` what came of it.
async function sweep({ prepare, act, input, check, from = 3 }) {
  let places = 0
  for (let nth = from; nth < 80; nth += STRIDE) {
    const root = await prepare()
    const before = git(root, ["rev-parse", "HEAD"])
    let landed = false
    const { answer, raced } = await saveWhile(nth, () => { landed = git(root, ["rev-parse", "HEAD"]) === before && act(root) !== false }, () => save(root, input))
    if (!raced || !landed) break
    places += 1
    await check(root, answer, `after Git call ${nth}: ${JSON.stringify(answer)}`)
  }
  assert.ok(places > 1, `only ${places} places were tried`)
}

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
      assert.ok(stepSaying(steps, /Another commit added notes\/out\/x\.md, and this checkout has its own/u), said)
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
  assert.match(answers[0].join("\n"), /Another commit added notes\/out\/x\.md, and this checkout has its own/u)
  assert.deepEqual(answers[1], answers[0])
})
