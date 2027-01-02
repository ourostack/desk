import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import fsModule, { existsSync, promises as fs, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { lockIndex, unlockIndex } from "../../../../../plugins/desk/mcp/src/util/index-lock.js"
import { withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { commitElsewhere, deskHolding, git, makeDesk, realSpawn, save, withSpawn, write } from "./_other_commits.js"
import { assertRoute } from "./_route_around.js"

const dead = 2147483647

function yieldLock(t) {
  const old = process.env.DESK_GIT_YIELD
  process.env.DESK_GIT_YIELD = "1"
  t.after(() => {
    if (old === undefined) delete process.env.DESK_GIT_YIELD
    else process.env.DESK_GIT_YIELD = old
  })
}

// As in a repair, read-tree writes the checkout and a private index, then the branch
// moves while the shared index still holds the old tree and the caller's staging.
async function repair(root, file, text, pid = dead) {
  const index = path.join(root, ".git", "index")
  const prepared = `${index}.desk-${pid}`
  await fs.copyFile(index, prepared)
  const target = commitElsewhere(root, file, text)
  const lock = `${index}.lock`
  await fs.writeFile(lock, `Desk process ${pid} is repairing this checkout to ${target}. Its prepared index is index.desk-${pid}.\nBranch: main\n`)
  git(root, ["read-tree", "-m", "-u", "HEAD^", "HEAD"], { env: { ...process.env, GIT_INDEX_FILE: prepared } })
  return { target, lock, prepared, index }
}

for (const tidy of [false, true]) for (const sparse of [false, true]) {
  const file = sparse ? "notes/k.bin" : "notes/k.png"
  const input = tidy ? { paths: ["notes/a.md", "notes/moved.md", file], tidy } : { paths: ["notes"] }
  const what = `${tidy ? "a tidy" : "a folder save"} beside ${sparse ? "a sparse file" : "an ignored file"}`
  async function checkout() {
    const root = await deskHolding({ ".gitignore": "*.png\n", "notes/a.md": "ours\n", "other.md": "unrelated\n", ...(sparse ? { [file]: "old\n" } : {}) })
    if (sparse) git(root, ["sparse-checkout", "set", "--no-cone", "/*", "!*.bin"])
    write(root, { "other.md": "staged elsewhere\n" })
    git(root, ["add", "other.md"])
    git(root, tidy ? ["mv", "notes/a.md", "notes/moved.md"] : ["rm", "-q", "notes/a.md"])
    return root
  }

  test(`${what} waits for a live repair and saves only the caller's work once it finishes`, async t => {
    const root = await checkout()
    const { target, lock, prepared, index } = await repair(root, file, "theirs\n", process.pid)
    const before = await Promise.all([lock, prepared, index].map(name => fs.readFile(name)))
    yieldLock(t)
    const answer = await save(root, input)
    assert.equal(git(root, ["rev-parse", "HEAD"]), target, JSON.stringify(answer))
    assert.deepEqual(await Promise.all([lock, prepared, index].map(name => fs.readFile(name))), before)
    assert.equal(answer.status, "commit_failed")
    assert.match(answer.commit.reason, /index\.lock/u)
    assert.match(answer.next, /save again/u)
    assertRoute(answer.commit.route_around)
    const retry = answer.commit.route_around.steps.find(step => step.tool === "desk_save")
    assert.deepEqual(retry.arguments, { ...input, message: "ours" })
    await fs.rename(prepared, index)
    await fs.unlink(lock)
    const saved = await save(root, retry.arguments)
    assert.equal(saved.status, "committed", JSON.stringify(saved))
    check(root, target)
  })

  test(`${what} leaves a dead repair's Git alone, then finishes installing its index`, async t => {
    const root = await checkout()
    const { target, lock, prepared } = await repair(root, file, "theirs\n")
    const writing = `${prepared}.lock`
    await fs.writeFile(writing, "")
    yieldLock(t)
    const answer = await save(root, input)
    assert.equal(git(root, ["rev-parse", "HEAD"]), target, JSON.stringify(answer))
    assert.ok([lock, prepared, writing].every(existsSync))
    assert.match(answer.next, /After \S+Z, call desk_save again/u)
    const retry = answer.commit.route_around.steps.find(step => step.tool === "desk_save")
    assert.deepEqual(retry.arguments, { ...input, message: "ours" })
    await fs.utimes(writing, 1, 1)
    const look = answer.commit.route_around.steps[0]
    assert.match(look.step, /old versions or deletions/u)
    assert.ok(look.argv.map(argv => git(root, argv.slice(3))).some(output => output.includes(file)))
    const saved = await save(root, retry.arguments)
    assert.equal(saved.status, "committed", JSON.stringify(saved))
    assert.ok(![lock, prepared, writing].some(existsSync))
    check(root, target)
  })

  function check(root, target) {
    assert.equal(git(root, ["rev-parse", "HEAD^"]), target)
    assert.equal(git(root, ["show", `HEAD:${file}`]), "theirs")
    assert.equal(existsSync(path.join(root, file)), !sparse)
    assert.equal(git(root, ["diff", "--no-renames", "--name-only", "HEAD^", "HEAD"]), tidy ? "notes/a.md\nnotes/moved.md" : "notes/a.md")
    if (tidy) assert.match(git(root, ["log", "-1", "--format=%B"]), /Desk-Tidy: true/u)
    assert.equal(git(root, ["diff", "--cached", "--name-only"]), "other.md")
    assert.equal(git(root, ["show", ":other.md"]), "staged elsewhere")
  }
}

test("a dead repair's index is installed before a caller saves the previous text back", async () => {
  const root = await makeDesk()
  const { target, lock } = await repair(root, "notes/a.md", "two\n")
  write(root, { "notes/a.md": "base\n", "notes/b.md": "unrelated\n" })
  const answer = await save(root, { paths: ["notes/a.md"] })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(existsSync(lock), false)
  assert.equal(git(root, ["rev-parse", "HEAD^"]), target)
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base")
  assert.equal(git(root, ["show", "HEAD^:notes/a.md"]), "two")
  assert.equal(git(root, ["show", "HEAD:notes/b.md"]), "base")
})

test("a tidy with only a staged move clears a dead repair even without a git add", async () => {
  const root = await makeDesk()
  git(root, ["mv", "notes/a.md", "notes/moved.md"])
  const { target, lock } = await repair(root, "notes/b.md", "their edit\n")
  const answer = await save(root, { paths: ["notes/a.md", "notes/moved.md"], tidy: true })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(existsSync(lock), false)
  assert.equal(git(root, ["rev-parse", "HEAD^"]), target)
  assert.equal(git(root, ["show", "HEAD:notes/b.md"]), "their edit")
  assert.equal(git(root, ["status", "--porcelain"]), "")
})

test("a save cannot trust the staged deletion if Git cannot locate the lock", async () => {
  const root = await makeDesk()
  git(root, ["rm", "-q", "notes/a.md"])
  const before = git(root, ["rev-parse", "HEAD"])
  const spawnGit = (cmd, args, options) => args.includes("index.lock") ? { status: 128, stderr: "failed" } : realSpawn(cmd, args, options)
  const answer = await desk_save({ deskRoot: root, input: { message: "ours", paths: ["notes"] }, spawnGit, schedulePush: () => assert.fail("no push") })
  assert.match(answer.commit.reason, /locate the index lock/u)
  assert.equal(git(root, ["rev-parse", "HEAD"]), before)
  assert.equal(git(root, ["diff", "--cached", "--name-only"]), "notes/a.md")
})

for (const tidy of [true, false]) test(`a repair that interrupts git add gets the same timed retry, without repeating the write (tidy: ${tidy})`, async t => {
  const root = await makeDesk()
  const index = path.join(root, ".git", "index")
  const target = git(root, ["rev-parse", "HEAD"])
  const writing = `${index}.desk-${dead}.lock`
  const spawn = (cmd, args, options) => {
    if (args[2] === "add") {
      writeFileSync(`${index}.lock`, `Desk process ${dead} is repairing this checkout to ${target}. Its prepared index is index.desk-${dead}.\n`)
      writeFileSync(writing, "")
    }
    return realSpawn(cmd, args, options)
  }
  yieldLock(t)
  if (tidy) write(root, { "notes/a.md": "ours\n" })
  const input = tidy ? { paths: ["notes/a.md"], tidy } : { files: [{ path: "notes/a.md", content: "ours\n" }] }
  const answer = await withSpawn(spawn, () => save(root, input))
  assert.match(answer.next, /After \S+Z, call desk_save again/u)
  const retry = answer.commit.route_around.steps.find(step => step.tool === "desk_save")
  assert.deepEqual(retry.arguments, { paths: ["notes/a.md"], message: "ours", ...(tidy ? { tidy } : {}) })
  await fs.utimes(writing, 1, 1)
  assert.equal((await save(root, retry.arguments)).status, "committed")
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "ours")
})

for (const holder of ["Desk", "Git", "released"]) test(`#4121: the index becomes locked during git add (${holder})`, async t => {
  yieldLock(t)
  const root = await makeDesk()
  const index = path.join(root, ".git", "index")
  const lock = `${index}.lock`
  const spawn = (cmd, args, options) => {
    if (args[2] !== "add") return realSpawn(cmd, args, options)
    if (holder === "Desk") assert.equal(lockIndex(index, "archiving in this checkout"), "locked")
    else writeFileSync(lock, "", { flag: "wx" })
    const result = realSpawn(cmd, args, { ...options, env: { ...options.env, GIT_TRACE: "1" } })
    if (holder === "released") fsModule.unlinkSync(lock)
    // Older Git adds instructions for a stale lock even when the owner is still working.
    result.stderr += "\nremove the file manually to continue.\n"
    return result
  }
  const answer = await withSpawn(spawn, () => save(root, { files: [{ path: "notes/a.md", content: "ours\n" }] }))
  assert.match(answer.next, /index\.lock.*save again/u)
  assert.doesNotMatch(JSON.stringify(answer), /remove the file manually/u)
  assert.equal(existsSync(lock), holder !== "released")
  if (holder !== "released") await fs.unlink(lock)
  const retry = answer.commit.route_around.steps[1]
  assert.deepEqual(retry.arguments, { paths: ["notes/a.md"], message: "ours" })
  assert.equal((await save(root, retry.arguments)).status, "committed")
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "ours")
})

for (const holder of ["Desk", "Git"]) test(`#4121: inspect and retry the first save after ${holder} releases the lock`, async t => {
  yieldLock(t)
  const root = await makeDesk()
  git(root, ["switch", "--orphan", "first"])
  const index = path.join(root, ".git", "index")
  if (holder === "Desk") assert.equal(lockIndex(index, "archiving in this checkout"), "locked")
  else writeFileSync(`${index}.lock`, "", { flag: "wx" })
  const answer = await save(root, { files: [{ path: "ours.md", content: "ours\n" }] })
  await fs.unlink(`${index}.lock`)
  write(root, { "elsewhere.md": "theirs\n" })
  git(root, ["add", "elsewhere.md"])
  const [look, retry] = answer.commit.route_around.steps
  assert.match(look.argv.map(argv => git(root, argv.slice(3))).join("\n"), /\?\? ours\.md/u)
  assert.equal((await save(root, retry.arguments)).status, "committed")
  assert.equal(git(root, ["ls-tree", "--name-only", "HEAD"]), "ours.md")
  assert.equal(git(root, ["diff", "--cached", "--name-only"]), "elsewhere.md")
})

for (const tidy of [true, false]) test(`a live repair that starts during the commit keeps its lock and HEAD (tidy: ${tidy})`, async t => {
  yieldLock(t)
  const root = await makeDesk()
  git(root, ["rm", "-q", "notes/a.md"])
  const lock = path.join(root, ".git/index.lock")
  let target
  const spawn = (cmd, args, opts) => {
    const result = realSpawn(cmd, args, opts)
    if (args.includes("commit-tree") && !target) {
      target = commitElsewhere(root, "notes/k.png", "incoming\n")
      writeFileSync(lock, `Desk process ${process.pid} is repairing this checkout to ${target}. Its prepared index is index.desk-${process.pid}.\n`)
    }
    return result
  }
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes/a.md"], tidy }))
  assert.ok(target)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.equal(git(root, ["rev-parse", "HEAD"]), target)
  assert.ok(existsSync(lock))
  assert.ok(!answer.commit.meanwhile)
})

test("a folder retry's checks reveal another user's untracked draft even when Git normally hides it", async t => {
  yieldLock(t)
  const root = await makeDesk()
  git(root, ["config", "status.showUntrackedFiles", "no"])
  const { lock, index, prepared } = await repair(root, "notes/b.md", "incoming\n", process.pid)
  write(root, { "notes/a.md": "ours\n" })
  const answer = await save(root, { paths: ["notes"] })
  await fs.rename(prepared, index)
  await fs.unlink(lock)
  write(root, { "notes/draft.md": "unrelated\n" })
  const [look, retry] = answer.commit.route_around.steps
  assert.match(look.argv.map(argv => git(root, argv.slice(3))).join("\n"), /\?\? notes\/draft.md/u)
  assert.match(retry.step, /exact files/u)
  assert.equal((await save(root, { ...retry.arguments, paths: ["notes/a.md"] })).status, "committed")
  assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", "notes/draft.md"]), "")
})

test("a tidy after an unowned lock is still a tidy", async t => {
  yieldLock(t)
  const root = await makeDesk()
  const lock = path.join(root, ".git/index.lock")
  write(root, { "notes/a.md": "ours\n" })
  await fs.writeFile(lock, "")
  const answer = await save(root, { paths: ["notes/a.md"], tidy: true })
  await fs.unlink(lock)
  const retry = answer.commit.route_around.steps.find(step => step.tool === "desk_save")
  assert.equal(retry.arguments.tidy, true)
  assert.equal((await save(root, retry.arguments)).status, "committed")
  assert.match(git(root, ["log", "-1", "--format=%B"]), /Desk-Tidy: true/u)
})

test("an unowned lock on a whole-desk save keeps a usable inspection and retry", async t => {
  yieldLock(t)
  const root = await makeDesk()
  git(root, ["config", "status.showUntrackedFiles", "no"])
  const lock = path.join(root, ".git/index.lock")
  await fs.writeFile(lock, "")
  const answer = await save(root, { paths: ["."] })
  await fs.unlink(lock)
  write(root, { "notes/new.md": "draft\n" })
  const [look, retry] = answer.commit.route_around.steps
  assert.match(look.argv.map(argv => git(root, argv.slice(3))).join("\n"), /\?\? notes\/new.md/u)
  assert.deepEqual(retry.arguments.paths, ["."])
})

test("a repair cannot acquire the index during the save's actual ref update", async () => {
  const root = await makeDesk()
  const index = path.join(root, ".git/index")
  const target = git(root, ["rev-parse", "HEAD"])
  write(root, { "notes/a.md": "ours\n" })
  let taken
  const spawn = (cmd, args, opts) => {
    // The later worktree receipt updates no branch and needs no index lock.
    if ((args[2] === "update-ref" && args.some(arg => arg.startsWith("refs/heads/"))) || args[2] === "var") taken = lockIndex(index, `repairing this checkout to ${target}`)
    return realSpawn(cmd, args, opts)
  }
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes"] }))
  assert.equal(taken, "held")
  assert.equal(answer.status, "committed")
  assert.equal(existsSync(`${index}.lock`), false)
})

test("#4121: access denied taking the final lock stops a whole-desk save with usable inspection steps", async t => {
  const root = await makeDesk()
  const target = git(root, ["rev-parse", "HEAD"])
  write(root, { "notes/a.md": "ours\n" })
  const claim = path.join(root, ".git", `index.desk-${process.pid}-claim`)
  const writeFile = fsModule.writeFileSync
  t.mock.method(fsModule, "writeFileSync", (file, ...args) => {
    if (file === claim) throw Object.assign(new Error("permission denied"), { code: "EACCES" })
    return writeFile(file, ...args)
  })
  syncBuiltinESMExports()
  try {
    const answer = await save(root, { paths: ["."] })
    assert.equal(git(root, ["rev-parse", "HEAD"]), target)
    assert.equal(answer.commit.route_around.held, true)
    assert.match(answer.commit.reason, /permission denied/u)
    assert.doesNotMatch(answer.next, /save again/u)
    const [look] = answer.commit.route_around.steps
    assert.match(look.argv.map(argv => git(root, argv.slice(3))).join("\n"), /\+ours/u)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test("a repair that wins the final lock keeps its index and the branch", async t => {
  const root = await makeDesk()
  const lock = path.join(root, ".git/index.lock")
  const target = git(root, ["rev-parse", "HEAD"])
  git(root, ["rm", "-q", "notes/a.md"])
  const link = fsModule.linkSync
  const holder = `Desk process ${process.pid} is repairing this checkout to ${target}. Its prepared index is index.desk-${process.pid}.\n`
  t.mock.method(fsModule, "linkSync", (from, to) => {
    if (to === lock) writeFileSync(lock, holder, { flag: "wx" })
    return link(from, to)
  })
  syncBuiltinESMExports()
  try {
    const answer = await save(root, { paths: ["notes"] })
    assert.equal(answer.status, "commit_failed")
    assert.equal(git(root, ["rev-parse", "HEAD"]), target)
    assert.equal(await fs.readFile(lock, "utf8"), holder)
    assert.match(answer.next, /index\.lock.*save again/u)
    assert.deepEqual(answer.commit.route_around.steps[1].arguments, { paths: ["notes"], message: "ours" })
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

for (const failUpdate of [false, true]) test(`a lock cleanup error never hides the result of the ref update (failed: ${failUpdate})`, async t => {
  const root = await makeDesk()
  const lock = path.join(root, ".git/index.lock")
  write(root, { "notes/a.md": "ours\n" })
  const remove = fsModule.rmSync
  t.mock.method(fsModule, "rmSync", (file, opts) => {
    if (file === lock) throw Object.assign(new Error("cannot remove"), { code: "EIO" })
    return remove(file, opts)
  })
  syncBuiltinESMExports()
  try {
    if (failUpdate) await fs.writeFile(path.join(root, ".git/refs/heads/main.lock"), "")
    const answer = await save(root, { paths: ["notes/a.md"] })
    assert.equal(answer.status, failUpdate ? "commit_failed" : "committed", JSON.stringify(answer))
    assert.match(failUpdate ? answer.commit.reason : answer.desk_note, /index\.lock.*EIO/u)
    assert.equal(git(root, ["show", "HEAD:notes/a.md"]), failUpdate ? "base" : "ours")
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    // This Desk runs on, so on Windows its lock still keeps a file open that nobody can remove.
    unlockIndex(path.join(root, ".git/index"))
  }
})

test("a folder save accepts the caller replacing a file with a folder and removing a gitlink", async () => {
  const root = await makeDesk()
  const commit = git(root, ["rev-parse", "HEAD"])
  for (const file of ["notes/gone", "notes/replaced"]) git(root, ["update-index", "--add", "--cacheinfo", `160000,${commit},${file}`])
  git(root, ["commit", "-qm", "gitlinks"])
  await fs.unlink(path.join(root, "notes/a.md"))
  await fs.mkdir(path.join(root, "notes/a.md"))
  write(root, { "notes/a.md/new.md": "nested\n", "notes/replaced": "file\n" })
  const answer = await save(root, { paths: ["notes"] })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/a.md/new.md"]), "nested")
  assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", "notes/gone"]), "")
  assert.equal(git(root, ["show", "HEAD:notes/replaced"]), "file")
})

test("a Crew retry keeps the shared file in files and cannot replace a later edit", async t => {
  yieldLock(t)
  const root = await deskHolding({ "_shared/note.md": "initial\n", "notes/b.md": "base\n" })
  const { lock, index, prepared } = await repair(root, "notes/b.md", "incoming\n", process.pid)
  const call = input => desk_save({ deskRoot: root, input, person: "pat", schedulePush() {} })
  const personal = await call({ files: [{ path: "desks/pat/private.md", content: "own\n" }], message: "personal" })
  const personalStep = personal.commit.route_around.steps.find(step => step.tool === "desk_save")
  assert.deepEqual(personalStep.arguments, { paths: ["desks/pat/private.md"], message: "personal" })
  const answer = await call({ files: [{ path: "_shared/new.md", content: "ours\n" }], message: "ours" })
  const retry = answer.commit.route_around.steps.find(step => step.tool === "desk_save")
  await fs.rename(prepared, index)
  await fs.unlink(lock)
  write(root, { "_shared/new.md": "later\n" })
  await assert.rejects(call(retry.arguments), /expected_hash/u)
  assert.equal(await fs.readFile(path.join(root, "_shared/new.md"), "utf8"), "later\n")
  write(root, { "_shared/new.md": "ours\n" })
  assert.equal((await call(retry.arguments)).status, "committed")
  assert.equal(git(root, ["show", "HEAD:_shared/new.md"]), "ours")
  assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", "desks/pat/private.md"]), "")
})

// Another Git can change the index even after the initial lock check.
async function changeIndex(root, input, afterAdd = false, replace = false, otherCommit = false) {
  let changed = false
  const spawn = (cmd, args, options) => {
    const result = realSpawn(cmd, args, options)
    if (!changed && (afterAdd ? args[2] === "add" : args.includes("--name-status") && args.includes("--cached"))) {
      changed = true
      if (otherCommit) commitElsewhere(root, "unrelated.md", "unrelated\n")
      if (replace) {
        const blob = git(root, ["hash-object", "-w", "--stdin"], { input: "someone else's staging\n" })
        git(root, ["update-index", "--cacheinfo", `100644,${blob},notes/a.md`])
      } else git(root, ["restore", "--staged", "notes/a.md"])
    }
    return result
  }
  const answer = await withSpawn(spawn, () => save(root, input))
  assert.ok(changed)
  return answer
}

for (const tidy of [true, false]) for (const otherCommit of [true, false]) test(`a competing staged version right after add is never mistaken for the caller's edit (tidy: ${tidy}, unrelated commit: ${otherCommit})`, async () => {
  const root = await makeDesk()
  const { target } = await repair(root, "notes/a.md", "two\n")
  write(root, { "notes/a.md": "base\n" })
  const answer = await changeIndex(root, { paths: ["notes/a.md"], tidy }, true, true, otherCommit)
  assert.equal(answer.status, "commit_failed")
  assert.equal(answer.commit.route_around.held, true)
  assert.equal(git(root, ["rev-parse", otherCommit ? "HEAD^" : "HEAD"]), target)
  assert.equal(git(root, ["show", ":notes/a.md"]), "someone else's staging")
  assert.equal(await fs.readFile(path.join(root, "notes/a.md"), "utf8"), "base\n")
})

for (const race of ["replace", "sibling", "remove", "unstage deletion"]) test(`a competing change after add stays out of a folder save: ${race}`, async () => {
  const root = await makeDesk()
  const target = git(root, ["rev-parse", "HEAD"])
  write(root, { "notes/a.md": "ours\n" })
  if (race === "unstage deletion") git(root, ["rm", "-q", "notes/b.md"])
  const spawn = (cmd, args, options) => {
    const result = realSpawn(cmd, args, options)
    if (args[2] === "add") {
      if (race === "unstage deletion") git(root, ["restore", "--staged", "notes/b.md"])
      else if (race === "remove") git(root, ["rm", "--cached", "-qf", "notes/a.md"])
      else {
        const file = race === "replace" ? "notes/a.md" : "notes/b.md"
        write(root, { [file]: "theirs\n" })
        git(root, ["add", file])
      }
    }
    return result
  }
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes"] }))
  assert.equal(git(root, ["rev-parse", "HEAD"]), target, JSON.stringify(answer))
  assert.equal(answer.commit.route_around.held, true)
})

test("a tidy cannot commit a move alone when its edit is unstaged during add", async () => {
  const root = await makeDesk()
  git(root, ["mv", "notes/b.md", "notes/moved.md"])
  write(root, { "notes/a.md": "ours\n" })
  const input = { paths: ["notes/b.md", "notes/moved.md", "notes/a.md"], tidy: true }
  const answer = await changeIndex(root, input, true)
  assert.equal(answer.status, "commit_failed")
  const retry = answer.commit.route_around.steps.find(step => step.tool === "desk_save")
  assert.equal((await save(root, retry.arguments)).status, "committed")
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "ours")
  assert.equal(git(root, ["show", "HEAD:notes/moved.md"]), "base")
})

test("a tidy that cannot verify what remains unstaged leaves the move staged", async () => {
  const root = await makeDesk()
  git(root, ["mv", "notes/b.md", "notes/moved.md"])
  write(root, { "notes/a.md": "ours\n" })
  const spawn = (cmd, args, opts) => args.includes("--ignore-submodules=all") ? { status: 128, stdout: "", stderr: "read failed" } : realSpawn(cmd, args, opts)
  const answer = await withSpawn(spawn, () => save(root, { paths: ["notes/a.md", "notes/b.md", "notes/moved.md"], tidy: true }))
  assert.match(answer.commit.reason, /could not check the tidy/u)
  assert.match(git(root, ["diff", "--cached", "--name-status"]), /R100\tnotes\/b.md\tnotes\/moved.md/u)
})

for (const afterAdd of [true, false]) test(`a refused save gives a consistent retry for only the caller's edit (unstaged immediately after add: ${afterAdd})`, async () => {
  const root = await makeDesk()
  write(root, { "notes/a.md": "ours\n", "notes/b.md": "unrelated\n" })
  const answer = await changeIndex(root, { paths: ["notes/a.md"] }, afterAdd)
  assert.equal(answer.status, "commit_failed")
  assert.match(answer.commit.reason, /save again/u)
  assert.match(answer.next, /save again/u)
  assert.match(answer.commit.route_around.summary, /save again/u)
  const step = answer.commit.route_around.steps.find((item) => item.tool === "desk_save")
  assert.ok(step, JSON.stringify(answer))
  assert.ok(answer.commit.route_around.steps[0].argv.some((argv) => argv.includes("--cached")))
  assert.deepEqual(step.arguments.paths, ["notes/a.md"])
  const retried = await save(root, step.arguments)
  assert.equal(retried.status, "committed")
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "ours")
  assert.equal(git(root, ["show", "HEAD:notes/b.md"]), "base")
})

test("a deferred checkout never offers to publish an edit after the index changed", async () => {
  const root = await makeDesk()
  write(root, { "notes/a.md": "ours\n" })
  const answer = await withPublicationMode({ DESK_PUBLICATION: "deferred" }, () => changeIndex(root, { paths: ["notes/a.md"] }))
  assert.equal(answer.status, "commit_failed")
  assert.doesNotMatch(answer.commit.reason, /save again/u)
  assert.equal(answer.commit.route_around.publication_deferred, true)
})

test("a missing file is not offered for blind retry when another process changes its index entry", async () => {
  const root = await makeDesk()
  git(root, ["rm", "-q", "notes/a.md"])
  const target = git(root, ["rev-parse", "HEAD"])
  const answer = await changeIndex(root, { paths: ["notes/a.md"] })
  assert.equal(answer.status, "commit_failed")
  assert.doesNotMatch(answer.commit.reason, /save again/u)
  assert.equal(answer.commit.route_around.held, true)
  assert.equal(git(root, ["rev-parse", "HEAD"]), target)
})
