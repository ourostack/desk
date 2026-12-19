import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { promises as fs, renameSync } from "node:fs"
import path from "node:path"
import { TOOL_IMPLS } from "../../../../../plugins/desk/mcp/src/server.js"
import { exists, mkTempDeskRoot, readFront } from "./_helpers.js"
import { commitAll, initGit, tasksTableBody } from "./_move_fixture.js"

const archived = "team/_archive/old-task"
const live = "team/old-task"
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trimEnd()
const reopen = (root, extra = {}, spawnGit = spawnSync) => TOOL_IMPLS.task_update({
  deskRoot: root, input: { track: "team", slug: "old-task", unarchive: true, ...extra }, schedulePush() {}, spawnGit,
})

async function write(root, file, text) {
  const target = path.join(root, file)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, text)
}

async function fixture() {
  const root = await mkTempDeskRoot()
  initGit(root)
  await write(root, ".gitignore", "__pycache__/\n")
  await write(root, "team/track.md", `---\ntitle: Team\n---\n${tasksTableBody([])}\n`)
  await write(root, `${archived}/task.md`, "---\ntrack: team\ntitle: Old task\nstatus: done\n---\nHistory\n")
  await write(root, `${archived}/evidence/report.txt`, "archive")
  commitAll(root)
  await write(root, "unrelated.txt", "staged")
  git(root, "add", "unrelated.txt")
  await write(root, "unrelated.txt", "unstaged")
  return root
}

test("task_update restores only the archived files beside local evidence, caches and empty directories", async () => {
  const root = await fixture()
  await write(root, `${live}/evidence/cleanup/download.log`, "private")
  await write(root, `${live}/__pycache__/main.pyc`, "ignored")
  await fs.mkdir(path.join(root, live, "scratch"))
  const status = git(root, "status", "--short", "--ignored", "-uall")
  const result = await reopen(root)
  assert.equal(result.to, live)
  assert.equal(result.commit, undefined)
  assert.equal(await exists(path.join(root, archived)), false)
  assert.equal((await readFront(path.join(root, live, "task.md"))).data.status, "done")
  assert.match(await fs.readFile(path.join(root, "team/track.md"), "utf8"), /`old-task` \| done/)
  assert.equal(await fs.readFile(path.join(root, live, "evidence/report.txt"), "utf8"), "archive")
  assert.equal(await fs.readFile(path.join(root, live, "evidence/cleanup/download.log"), "utf8"), "private")
  assert.equal(await fs.readFile(path.join(root, live, "__pycache__/main.pyc"), "utf8"), "ignored")
  assert.deepEqual(await fs.readdir(path.join(root, live, "scratch")), [])
  assert.equal(git(root, "status", "--short", "--ignored", "-uall"), status)
  assert.equal(git(root, "show", ":unrelated.txt"), "staged")
  assert.equal(await fs.readFile(path.join(root, "unrelated.txt"), "utf8"), "unstaged")
  assert.deepEqual(git(root, "diff", "--name-only", "--no-renames", "HEAD^", "HEAD").split("\n"), [
    `${archived}/evidence/report.txt`, `${archived}/task.md`, `${live}/evidence/report.txt`, `${live}/task.md`, "team/track.md",
  ])
})

async function refuses(root, blocker) {
  const before = [git(root, "rev-parse", "HEAD"), git(root, "ls-files", "-s"), git(root, "status", "--short", "--ignored", "-uall")]
  await assert.rejects(reopen(root, { allow_dirty: true }), (error) => {
    assert.equal(error.code, "task_update_move_target_already_exists_at")
    assert.ok(error.message.includes(`${live}/${blocker}`), error.message)
    return true
  })
  assert.deepEqual([git(root, "rev-parse", "HEAD"), git(root, "ls-files", "-s"), git(root, "status", "--short", "--ignored", "-uall")], before)
  assert.equal(await fs.readFile(path.join(root, archived, "evidence/report.txt"), "utf8"), "archive")
  assert.match(await fs.readFile(path.join(root, archived, "task.md"), "utf8"), /History/)
}

for (const file of ["task.md", "evidence/report.txt", "evidence", "evidence/report.txt/child"]) {
  test(`unarchive names the blocker at ${file} without changing the desk`, async () => {
    const root = await fixture()
    await write(root, `${live}/${file}`, "local")
    await refuses(root, file.replace("/child", ""))
    assert.equal(await fs.readFile(path.join(root, live, file), "utf8"), "local")
  })
}

for (const state of ["tracked", "added", "deleted"]) {
  test(`unarchive refuses a target absent from the worktree (${state})`, async () => {
    const root = await fixture()
    const file = `${live}/other.txt`
    await write(root, file, "belongs to another card")
    git(root, "add", file)
    if (state !== "added") git(root, "commit", "-qm", "live", "--", file)
    if (state === "deleted") git(root, "rm", "-q", file)
    else await fs.unlink(path.join(root, file))
    await refuses(root, "other.txt")
  })
}

test("unarchive never restores through a link even when it points inside the desk", async () => {
  const root = await fixture()
  await fs.mkdir(path.join(root, live))
  const elsewhere = path.join(root, "elsewhere")
  await fs.mkdir(elsewhere)
  await fs.symlink(elsewhere, path.join(root, live, "evidence"), "junction")
  await refuses(root, "evidence")
  assert.deepEqual(await fs.readdir(elsewhere), [])
})

test("unarchive does not write into an embedded repository", async () => {
  const root = await fixture()
  await write(root, `${live}/evidence/.git`, "gitdir: elsewhere")
  await refuses(root, "evidence/.git")
})

async function linkedDesk() {
  const root = await fixture()
  const origin = await mkTempDeskRoot()
  git(origin, "init", "-q", "--bare", "-b", "main")
  git(root, "remote", "add", "origin", origin)
  git(root, "push", "-qu", "origin", "main")
  git(root, "remote", "set-head", "origin", "main")
  const worktree = await mkTempDeskRoot()
  git(root, "worktree", "add", "-q", "-b", "feature", worktree, "origin/main")
  return { root, origin, worktree }
}

test("a worktree publishes only the restored files without following local Markdown links", async () => {
  const { origin, worktree } = await linkedDesk()
  await write(worktree, `${archived}/__pycache__/ignored`, "archive scratch")
  await write(worktree, `${live}/evidence/local.log`, "private")
  await fs.symlink(path.join(worktree, live, "evidence"), path.join(worktree, live, "notes.md"), "junction")

  const result = await reopen(worktree)
  assert.equal(result.commit, undefined)
  assert.deepEqual(git(origin, "ls-tree", "-r", "--name-only", "main", "--", live, archived).split("\n"), [
    `${live}/evidence/report.txt`, `${live}/task.md`,
  ])
  assert.equal(await fs.readFile(path.join(worktree, live, "evidence/local.log"), "utf8"), "private")
  assert.equal(await fs.readFile(path.join(worktree, archived, "__pycache__/ignored"), "utf8"), "archive scratch")
  assert.ok((await fs.lstat(path.join(worktree, live, "notes.md"))).isSymbolicLink())
})

test("a worktree never replaces a newer report on the default branch", async () => {
  const { root, origin, worktree } = await linkedDesk()
  await write(worktree, `${live}/scratch`, "private")
  await write(root, `${live}/evidence/report.txt`, "new remote report")
  git(root, "add", live)
  git(root, "commit", "-qm", "another writer", "--", live)
  git(root, "push", "-q", "origin", "main")
  const before = git(origin, "rev-parse", "main")
  const result = await reopen(worktree)
  assert.equal(git(origin, "rev-parse", "main"), before)
  assert.equal(git(origin, "show", `main:${live}/evidence/report.txt`), "new remote report")
  assert.equal(git(origin, "show", `main:${archived}/evidence/report.txt`), "archive")
  assert.equal(result.commit.status, "failed")
  assert.match(result.commit.reason, /report\.txt/)
  assert.equal(result.commit.route_around.held, true)
  assert.equal(git(worktree, "show", `:${live}/evidence/report.txt`), "archive")
  assert.equal(await fs.readFile(path.join(worktree, live, "scratch"), "utf8"), "private")
})

test("a rejected push cannot requalify the restore on a checkout that advanced to another writer's commit", async () => {
  const { root, origin, worktree } = await linkedDesk()
  await write(worktree, `${live}/scratch`, "local")
  await write(root, `${live}/evidence/report.txt`, "other writer")
  git(root, "add", live)
  git(root, "commit", "-qm", "competing report", "--", live)
  const competing = git(root, "rev-parse", "HEAD")
  let changed = false
  const race = (cmd, args, options) => {
    if (!changed && args.includes("push")) {
      changed = true
      git(root, "push", "-q", "origin", "main")
      git(worktree, "update-ref", "HEAD", competing)
      return { status: 1, stderr: "rejected" }
    }
    return spawnSync(cmd, args, options)
  }
  const result = await reopen(worktree, {}, race)
  assert.equal(git(origin, "rev-parse", "main"), competing)
  assert.equal(result.commit.status, "failed")
  assert.equal(git(origin, "show", `main:${live}/evidence/report.txt`), "other writer")
})

test("unarchive refuses to patch a linked source card through another file", { skip: process.platform === "win32" }, async () => {
  const root = await fixture()
  const file = path.join(root, archived, "task.md")
  await fs.rename(file, path.join(root, "other.md"))
  await fs.symlink(path.join(root, "other.md"), file)
  commitAll(root)
  await write(root, `${live}/scratch`, "local")
  const before = await fs.readFile(file, "utf8")
  await assert.rejects(reopen(root), /team\/_archive\/old-task\/task.md/)
  assert.equal(await fs.readFile(file, "utf8"), before)
  assert.equal(await exists(path.join(root, live, "task.md")), false)
})

test("a legacy slug cannot widen the Git pathspec and stage a different task", async () => {
  const root = await fixture()
  git(root, "mv", archived, "team/_archive/old[1]")
  commitAll(root)
  await fs.mkdir(path.join(root, "team/old[1]"))
  await write(root, "team/old1/task.md", "private")
  const before = git(root, "ls-files", "-s")
  await assert.rejects(reopen(root, { slug: "old[1]" }), /old\[1\]/)
  assert.equal(git(root, "ls-files", "-s"), before)
  assert.equal(await exists(path.join(root, "team/_archive/old[1]/task.md")), true)
})

test("retrying with an unused to_slug preserves the other card and restores the archived one", async () => {
  const root = await fixture()
  await write(root, `${live}/task.md`, "someone else's card")
  await refuses(root, "task.md")
  await fs.mkdir(path.join(root, "team/reopened-task"))
  const result = await reopen(root, { to_slug: "reopened-task" })
  assert.equal(result.to, "team/reopened-task")
  assert.equal(await fs.readFile(path.join(root, live, "task.md"), "utf8"), "someone else's card")
  assert.match(git(root, "show", "HEAD:team/reopened-task/task.md"), /History/)
})

test("unarchive leaves a pending archive and an unreadable index alone", async () => {
  const root = await fixture()
  await write(root, `${live}/scratch`, "local")
  await write(root, `${archived}/notes`, "pending")
  git(root, "add", `${archived}/notes`)
  const before = git(root, "ls-files", "-s")
  await assert.rejects(reopen(root), /finish.*archive/i)
  await assert.rejects(reopen(root, { to_slug: "another-task" }), /finish.*archive/i)
  const unavailable = (cmd, args, options) => args.includes("ls-files") ? { status: 1, stderr: "read error" } : spawnSync(cmd, args, options)
  await assert.rejects(reopen(root, {}, unavailable), /git/i)
  assert.equal(git(root, "ls-files", "-s"), before)
  assert.equal(await exists(path.join(root, live, "task.md")), false)
  assert.equal(await fs.readFile(path.join(root, archived, "notes"), "utf8"), "pending")
})

for (const when of ["before", "after", "disk only"]) {
  test(`a failed move restores earlier leaves and keeps local files and staged work intact (${when})`, async () => {
    const root = await fixture()
    await write(root, `${live}/scratch`, "local")
    const before = git(root, "ls-files", "-s")
    const failCard = (cmd, args, options) => {
      if (!args.includes("mv") || !args.includes(`${archived}/task.md`)) return spawnSync(cmd, args, options)
      if (when === "after") spawnSync(cmd, args, options)
      if (when === "disk only") renameSync(path.join(root, archived, "task.md"), path.join(root, live, "task.md"))
      return { status: null, stderr: "cannot move card" }
    }
    await assert.rejects(reopen(root, {}, failCard), /cannot move card/)
    assert.equal(git(root, "ls-files", "-s"), before)
    assert.equal(await fs.readFile(path.join(root, archived, "evidence/report.txt"), "utf8"), "archive")
    assert.match(await fs.readFile(path.join(root, archived, "task.md"), "utf8"), /History/)
    assert.equal(await fs.readFile(path.join(root, live, "scratch"), "utf8"), "local")
    assert.deepEqual(await fs.readdir(path.join(root, live)), ["scratch"])
  })
}

test("an uncertain move never rolls a replacement file into the archive", async () => {
  const root = await fixture()
  await write(root, `${live}/scratch`, "local")
  const failCard = (cmd, args, options) => {
    if (!args.includes("mv") || !args.includes(`${archived}/task.md`)) return spawnSync(cmd, args, options)
    renameSync(path.join(root, archived, "task.md"), path.join(root, "moved-by-another-writer"))
    renameSync(path.join(root, live, "scratch"), path.join(root, live, "task.md"))
    return { status: null, stderr: "cannot move card" }
  }
  await assert.rejects(reopen(root, {}, failCard), { code: "task_update_move_unconfirmed" })
  assert.equal(await fs.readFile(path.join(root, archived, "evidence/report.txt"), "utf8"), "archive")
  assert.equal(await fs.readFile(path.join(root, live, "task.md"), "utf8"), "local")
  assert.match(await fs.readFile(path.join(root, "moved-by-another-writer"), "utf8"), /History/)
})

test("recovery of a disk-only move never unlinks a later writer's live file", async (t) => {
  const root = await fixture()
  const original = path.join(root, archived, "task.md")
  const restored = path.join(root, live, "task.md")
  await write(root, `${live}/replacement`, "other writer")
  const link = fs.link
  t.mock.method(fs, "link", async (from, to) => {
    await link(from, to)
    if (to === original) renameSync(path.join(root, live, "replacement"), restored)
  })
  const interrupted = (cmd, args, options) => {
    if (!args.includes("mv") || !args.includes(`${archived}/task.md`)) return spawnSync(cmd, args, options)
    renameSync(original, restored)
    return { status: null, stderr: "interrupted" }
  }
  await assert.rejects(reopen(root, {}, interrupted), /interrupted/)
  assert.match(await fs.readFile(original, "utf8"), /History/)
  assert.equal(await fs.readFile(restored, "utf8"), "other writer")
})

test("a replacement that arrives during the index read stays at the live path", async () => {
  const root = await fixture()
  const original = path.join(root, archived, "task.md")
  const restored = path.join(root, live, "task.md")
  await write(root, `${live}/replacement`, "other writer")
  let interrupted = false
  const race = (cmd, args, options) => {
    if (args.includes("mv") && args.includes(`${archived}/task.md`)) {
      renameSync(original, restored)
      interrupted = true
      return { status: null, stderr: "interrupted" }
    }
    if (interrupted && args.includes("ls-files") && args.includes("-s")) {
      interrupted = false
      renameSync(restored, path.join(root, "other-location"))
      renameSync(path.join(root, live, "replacement"), restored)
    }
    return spawnSync(cmd, args, options)
  }
  await assert.rejects(reopen(root, {}, race), /interrupted/)
  assert.match(await fs.readFile(path.join(root, "other-location"), "utf8"), /History/)
  assert.equal(await fs.readFile(restored, "utf8"), "other writer")
})

test("a sparse companion absent on disk stays in the archive index on failure and moves on retry", async () => {
  const root = await fixture()
  git(root, "sparse-checkout", "set", "--no-cone", "/*", "!report.txt")
  await write(root, `${live}/scratch`, "local")
  assert.equal(await exists(path.join(root, archived, "evidence/report.txt")), false)
  const before = git(root, "ls-files", "-s")
  const fail = (cmd, args, options) => args.includes("mv") ? { status: 1, stderr: "locked" } : spawnSync(cmd, args, options)
  await assert.rejects(reopen(root, {}, fail), /locked/)
  assert.equal(git(root, "ls-files", "-s"), before)
  assert.equal((await reopen(root)).commit, undefined)
  assert.equal(git(root, "show", `HEAD:${live}/evidence/report.txt`), "archive")
})
