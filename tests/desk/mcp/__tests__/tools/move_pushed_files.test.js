import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { moveTaskWith, renameTrackWith } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { mkTempDeskRoot } from "./_helpers.js"

const CARD = "---\ntitle: Synthetic task\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\nKeep this work.\n"
const TRACK = "---\ntitle: Synthetic track\n---\n\n# Track\n"
const operations = {
  task: { input: { track: "source", slug: "job", to_track: "other" }, from: "source/job", to: "other/job", run: (args) => moveTaskWith(task_update, args) },
  merge: { input: { track: "source", slug: "job", into_task: "keeper" }, from: "source/job", to: "source/keeper/_iterations/2026-01-01-job", run: (args) => moveTaskWith(task_update, args) },
  track: { input: { slug: "source", rename_to: "renamed" }, from: "source", to: "renamed", run: (args) => renameTrackWith(track_update, args) },
}

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 30_000 })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

async function fixture() {
  const root = await mkTempDeskRoot()
  const origin = path.join(root, "origin.git"), main = path.join(root, "main"), mine = path.join(root, "mine")
  await fs.mkdir(main)
  git(root, ["init", "-q", "--bare", "-b", "main", origin])
  git(main, ["init", "-q", "-b", "main"])
  git(main, ["config", "user.email", "test@example.com"])
  git(main, ["config", "user.name", "Test"])
  for (const folder of ["source/job", "source/keeper", "other"]) await fs.mkdir(path.join(main, folder), { recursive: true })
  for (const folder of ["source/job", "source/keeper"]) await fs.writeFile(path.join(main, folder, "task.md"), CARD)
  for (const folder of ["source", "other"]) await fs.writeFile(path.join(main, folder, "track.md"), TRACK)
  await fs.writeFile(path.join(main, "source/job/notes.md"), "Original notes.\n")
  git(main, ["add", "."])
  git(main, ["commit", "-qm", "Synthetic desk"])
  git(main, ["remote", "add", "origin", origin])
  git(main, ["push", "-q", "-u", "origin", "main"])
  git(main, ["remote", "set-head", "origin", "main"])
  git(main, ["worktree", "add", "-q", "-b", "moving", mine, "origin/main"])
  return { origin, main, mine }
}

async function change(main, kind, file) {
  const target = path.join(main, file)
  if (kind === "delete") await fs.unlink(target)
  else {
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, "Already pushed by another session.\n")
  }
  git(main, ["add", "-A"])
  git(main, ["commit", "-qm", `Another session: ${kind}`])
}

const publish = (f) => git(f.main, ["push", "-q", "origin", "main"])
const invoke = (f, operation, spawnGit = spawnSync) => operation.run({
  deskRoot: f.mine, input: operation.input, spawnGit,
  schedulePush() { f.queued = true },
})

for (const [name, operation] of Object.entries(operations)) {
  for (const kind of ["edit", "add", "delete"]) for (const when of ["before", "during"]) {
    test(`${name} move keeps a pushed ${kind} ${when} publication`, async () => {
      const f = await fixture()
      const file = `source/job/${kind === "add" ? "extra.md" : "notes.md"}`
      await change(f.main, kind, file)
      if (when === "before") publish(f)
      let pushes = 0
      const spawnGit = (command, args, options) => {
        if (args.includes("push") && ++pushes === 1 && when === "during") publish(f)
        return spawnSync(command, args, options)
      }
      const remote = git(f.main, ["rev-parse", "HEAD"])
      const result = await invoke(f, operation, spawnGit)
      assert.equal(git(f.origin, ["rev-parse", "main"]), remote, JSON.stringify(result))
      assert.equal(result.commit?.status, "failed", JSON.stringify(result))
      assert.match(result.commit.reason, new RegExp(file.replaceAll(".", "\\.")), JSON.stringify(result))
      assert.match(JSON.stringify(result.commit.route_around), /staged move|staged files/u)
      assert.equal(result.desk_push, undefined)
      assert.notEqual(f.queued, true)
      assert.equal(git(f.mine, ["ls-files", "--", operation.from]), "", "the local move stays staged, not undone")
      assert.notEqual(git(f.mine, ["ls-files", "--", operation.to]), "")
      assert.equal(pushes, when === "during" ? 1 : 0)
    })
  }

  test(`${name} move publishes despite an unrelated push outside its folders`, async () => {
    const f = await fixture()
    await change(f.main, "add", "unrelated.md")
    publish(f)
    const result = await invoke(f, operation)
    assert.equal(result.commit, undefined, JSON.stringify(result))
    if (name !== "track") assert.equal(result.desk_push, "published")
    assert.equal(git(f.origin, ["show", "main:unrelated.md"]), "Already pushed by another session.")
    assert.equal(git(f.origin, ["show", `main:${operation.to}/${name === "track" ? "job/" : ""}notes.md`]), "Original notes.")
    assert.equal(git(f.origin, ["ls-tree", "main", "--", operation.from]), "")
  })

  test(`${name} move preserves a file pushed only to its destination`, async () => {
    const f = await fixture()
    const file = `${operation.to}/remote-only.md`
    await change(f.main, "add", file)
    publish(f)
    const remote = git(f.origin, ["rev-parse", "main"])
    const result = await invoke(f, operation)
    assert.equal(result.commit?.status, "failed", JSON.stringify(result))
    assert.match(result.commit.reason, /remote-only\.md/u)
    assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
    assert.equal(git(f.origin, ["show", `main:${file}`]), "Already pushed by another session.")
  })
}

test("a move stops when a pushed file was changed back to its earlier version", async () => {
  const f = await fixture()
  await fs.writeFile(path.join(f.mine, "source/job/notes.md"), "This branch's notes.\n")
  git(f.mine, ["add", "source/job/notes.md"])
  git(f.mine, ["commit", "-qm", "Local notes"])
  await change(f.main, "edit", "source/job/notes.md")
  await fs.writeFile(path.join(f.main, "source/job/notes.md"), "Original notes.\n")
  git(f.main, ["add", "source/job/notes.md"])
  git(f.main, ["commit", "-qm", "Restore notes"])
  publish(f)
  const remote = git(f.origin, ["rev-parse", "main"])
  const result = await invoke(f, operations.task)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /source\/job\/notes\.md/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
})

test("a move can publish a file changed only on its own branch", async () => {
  const f = await fixture()
  await fs.writeFile(path.join(f.mine, "source/job/notes.md"), "This branch's notes.\n")
  git(f.mine, ["add", "source/job/notes.md"])
  git(f.mine, ["commit", "-qm", "Local notes"])
  const result = await invoke(f, operations.task)
  assert.equal(result.commit, undefined, JSON.stringify(result))
  assert.equal(git(f.origin, ["show", "main:other/job/notes.md"]), "This branch's notes.")
})

test("a move checks the head from before the folder was staged", async () => {
  const f = await fixture()
  await change(f.main, "edit", "source/job/notes.md")
  publish(f)
  let advanced = false
  const spawnGit = (command, args, options) => {
    const result = spawnSync(command, args, options)
    if (!advanced && args.includes("mv") && result.status === 0) {
      advanced = true
      git(f.mine, ["fetch", "origin", "main"])
      git(f.mine, ["update-ref", "HEAD", git(f.main, ["rev-parse", "HEAD"])])
    }
    return result
  }
  const remote = git(f.origin, ["rev-parse", "main"])
  const result = await invoke(f, operations.task, spawnGit)
  assert.equal(advanced, true)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /source\/job\/notes\.md/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
})

for (const [name, head] of [["failed read", { status: 1, stdout: "", stderr: "HEAD unavailable" }], ["empty result", { status: 0, stdout: "", stderr: "" }]]) {
  test(`a move stops when it cannot pin the starting HEAD (${name})`, async () => {
    const f = await fixture()
    const spawnGit = (command, args, options) => args.includes("HEAD^{commit}")
      ? head
      : spawnSync(command, args, options)
    await assert.rejects(invoke(f, operations.task, spawnGit), /reading HEAD before the move/u)
    assert.equal(git(f.mine, ["status", "--porcelain"]), "")
  })
}

test("a move stops when HEAD cannot be read during publication", async () => {
  const f = await fixture()
  let headReads = 0
  const spawnGit = (command, args, options) => {
    if (args.includes("HEAD^{commit}") && ++headReads === 2) return { status: 1, stdout: "", stderr: "HEAD unavailable" }
    return spawnSync(command, args, options)
  }
  const remote = git(f.origin, ["rev-parse", "main"])
  const result = await invoke(f, operations.task, spawnGit)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /checkout changed after the move began/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
})

test("a move stops when HEAD advances after the publisher's first race check", async () => {
  const f = await fixture()
  const original = git(f.mine, ["rev-parse", "HEAD"])
  await fs.writeFile(path.join(f.mine, "unrelated.md"), "Local work.\n")
  git(f.mine, ["add", "unrelated.md"])
  git(f.mine, ["commit", "-qm", "Local unrelated work"])
  let advanced = false
  const spawnGit = (command, args, options) => {
    const result = spawnSync(command, args, options)
    if (!advanced && args.includes("--diff-merges=first-parent") && result.status === 0) {
      advanced = true
      git(f.mine, ["update-ref", "HEAD", original])
    }
    return result
  }
  const remote = git(f.origin, ["rev-parse", "main"])
  const result = await invoke(f, operations.task, spawnGit)
  assert.equal(advanced, true)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /checkout changed after the move began/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
})

test("an unrelated merge does not stop a move", async () => {
  const f = await fixture()
  git(f.main, ["branch", "side"])
  await change(f.main, "edit", "source/job/notes.md")
  publish(f)
  git(f.mine, ["fetch", "origin", "main"])
  git(f.mine, ["merge", "--ff-only", "origin/main"])
  git(f.main, ["checkout", "-q", "side"])
  await change(f.main, "add", "unrelated.md")
  git(f.main, ["checkout", "-q", "main"])
  git(f.main, ["merge", "--no-ff", "-qm", "Merge unrelated work", "side"])
  publish(f)
  const result = await invoke(f, operations.task)
  assert.equal(result.commit, undefined, JSON.stringify(result))
  assert.equal(git(f.origin, ["show", "main:other/job/notes.md"]), "Already pushed by another session.")
  assert.equal(git(f.origin, ["show", "main:unrelated.md"]), "Already pushed by another session.")
})

test("a move detects a side branch that changed and restored a file", async () => {
  const f = await fixture()
  git(f.main, ["checkout", "-qb", "side"])
  await change(f.main, "edit", "source/job/notes.md")
  await fs.writeFile(path.join(f.main, "source/job/notes.md"), "Original notes.\n")
  git(f.main, ["add", "."])
  git(f.main, ["commit", "-qm", "Restore notes"])
  git(f.main, ["checkout", "-q", "main"])
  git(f.main, ["merge", "--no-ff", "-qm", "Merge side", "side"])
  publish(f)
  await fs.writeFile(path.join(f.mine, "source/job/notes.md"), "Local notes.\n")
  git(f.mine, ["add", "."])
  git(f.mine, ["commit", "-qm", "Local notes"])
  const remote = git(f.origin, ["rev-parse", "main"])
  const result = await invoke(f, operations.task)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /source\/job\/notes\.md/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
})

test("a move stops if HEAD advances after staging a log", async () => {
  const f = await fixture()
  const file = "source/job/log.md"
  await fs.writeFile(path.join(f.main, file), "# Log\n\nOriginal entry.\n")
  git(f.main, ["add", "."])
  git(f.main, ["commit", "-qm", "Add log"])
  publish(f)
  git(f.mine, ["fetch", "origin", "main"])
  git(f.mine, ["merge", "--ff-only", "origin/main"])
  await change(f.main, "edit", file)
  publish(f)
  let advanced = false
  const spawnGit = (command, args, options) => {
    const result = spawnSync(command, args, options)
    if (!advanced && args.includes("mv") && result.status === 0) {
      advanced = true
      git(f.mine, ["fetch", "origin", "main"])
      git(f.mine, ["update-ref", "HEAD", git(f.main, ["rev-parse", "HEAD"])])
    }
    return result
  }
  const remote = git(f.origin, ["rev-parse", "main"])
  const result = await invoke(f, operations.task, spawnGit)
  assert.equal(advanced, true)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
})

test("a move does not restore a remotely deleted log", async () => {
  const f = await fixture()
  await fs.writeFile(path.join(f.main, "source/job/log.md"), "A log.\n")
  git(f.main, ["add", "."])
  git(f.main, ["commit", "-qm", "Add log"])
  publish(f)
  git(f.mine, ["fetch", "origin", "main"])
  git(f.mine, ["merge", "--ff-only", "origin/main"])
  await change(f.main, "delete", "source/job/log.md")
  publish(f)
  const remote = git(f.origin, ["rev-parse", "main"])
  const result = await invoke(f, operations.task)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /source\/job\/log\.md/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
})

for (const [name, operation] of Object.entries(operations)) for (const kind of ["edit", "add", "delete"]) for (const when of ["before", "during"]) {
  test(`${name} move keeps a pushed log ${kind} ${when} publication`, async () => {
    const f = await fixture()
    const file = "source/job/log.md"
    if (kind !== "add") {
      await fs.writeFile(path.join(f.main, file), "# Log\n\nOriginal entry.\n")
      git(f.main, ["add", "."])
      git(f.main, ["commit", "-qm", "Add log"])
      publish(f)
      git(f.mine, ["fetch", "origin", "main"])
      git(f.mine, ["merge", "--ff-only", "origin/main"])
    }
    await change(f.main, kind, file)
    if (when === "before") publish(f)
    let raced = false
    const spawnGit = (command, args, options) => {
      if (!raced && when === "during" && args.includes("push")) {
        raced = true
        publish(f)
      }
      return spawnSync(command, args, options)
    }
    const remote = git(f.main, ["rev-parse", "HEAD"])
    const result = await invoke(f, operation, spawnGit)
    if (result.commit) {
      assert.equal(result.commit.status, "failed", JSON.stringify(result))
      assert.match(result.commit.reason, /source\/job\/log\.md/u)
      assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
    } else {
      const target = `${operation.to}/${name === "track" ? "job/" : ""}log.md`
      const shown = spawnSync("git", ["-C", f.origin, "show", `main:${target}`], { encoding: "utf8" })
      if (kind === "delete") assert.notEqual(shown.status, 0)
      else assert.match(shown.stdout, /Already pushed by another session\./u)
    }
  })
}

test("a move stops if Git cannot read the folder history", async () => {
  const f = await fixture()
  const remote = git(f.origin, ["rev-parse", "main"])
  const spawnGit = (command, args, options) => args.includes("--diff-merges=first-parent")
    ? { status: 1, stdout: "", stderr: "history unavailable" }
    : spawnSync(command, args, options)
  const result = await invoke(f, operations.task, spawnGit)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /Git returned no history or comparison for the moved folders/u)
  assert.match(JSON.stringify(result.commit.route_around), /staged move/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
})

for (const fetched of [false, true]) test(`a move stops after the tracked remote is rewound across a folder change${fetched ? " and fetched" : ""}`, async () => {
  const f = await fixture()
  const original = git(f.main, ["rev-parse", "HEAD"])
  await change(f.main, "edit", "source/job/notes.md")
  publish(f)
  git(f.mine, ["fetch", "origin", "main"])
  git(f.mine, ["merge", "--ff-only", "origin/main"])
  git(f.origin, ["update-ref", "refs/heads/main", original])
  if (fetched) git(f.mine, ["fetch", "origin", "main"])
  const result = await invoke(f, operations.task)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /source\/job\/notes\.md/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), original)
})
