import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { existsSync, promises as fs, writeFileSync } from "node:fs"
import { withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { commitElsewhere, deskHolding, git, makeDesk, realSpawn, save, withSpawn, write } from "./_other_commits.js"
import { assertRoute } from "./_route_around.js"

const dead = 2147483647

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
    t.after(() => { delete process.env.DESK_GIT_YIELD })
    process.env.DESK_GIT_YIELD = "1"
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
    t.after(() => { delete process.env.DESK_GIT_YIELD })
    process.env.DESK_GIT_YIELD = "1"
    const answer = await save(root, input)
    assert.equal(git(root, ["rev-parse", "HEAD"]), target, JSON.stringify(answer))
    assert.ok([lock, prepared, writing].every(existsSync))
    assert.match(answer.next, /After \S+Z, call desk_save again/u)
    const retry = answer.commit.route_around.steps.find(step => step.tool === "desk_save")
    assert.deepEqual(retry.arguments, { ...input, message: "ours" })
    await fs.utimes(writing, 1, 1)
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

test("a repair that interrupts git add gets the same timed retry, without repeating the write", async t => {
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
  t.after(() => { delete process.env.DESK_GIT_YIELD })
  process.env.DESK_GIT_YIELD = "1"
  const answer = await withSpawn(spawn, () => save(root, { files: [{ path: "notes/a.md", content: "ours\n" }] }))
  assert.match(answer.next, /After \S+Z, call desk_save again/u)
  const retry = answer.commit.route_around.steps.find(step => step.tool === "desk_save")
  assert.deepEqual(retry.arguments, { paths: ["notes/a.md"], message: "ours" })
  await fs.utimes(writing, 1, 1)
  assert.equal((await save(root, retry.arguments)).status, "committed")
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "ours")
})

// Another Git can change the index even after the initial lock check.
async function changeIndex(root, input) {
  let changed = false
  const spawn = (cmd, args, options) => {
    const result = realSpawn(cmd, args, options)
    if (!changed && args.includes("--name-status") && args.includes("--cached")) {
      changed = true
      git(root, ["restore", "--staged", "notes/a.md"])
    }
    return result
  }
  const answer = await withSpawn(spawn, () => save(root, input))
  assert.ok(changed)
  return answer
}

test("a save refused after staging gives a consistent retry for only the caller's edit", async () => {
  const root = await makeDesk()
  write(root, { "notes/a.md": "ours\n", "notes/b.md": "unrelated\n" })
  const answer = await changeIndex(root, { paths: ["notes/a.md"] })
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
