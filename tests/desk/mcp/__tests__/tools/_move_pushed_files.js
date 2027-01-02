import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync } from "node:fs"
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

async function fixture({ finished = false } = {}) {
  const root = await mkTempDeskRoot()
  const origin = path.join(root, "origin.git"), main = path.join(root, "main"), mine = path.join(root, "mine")
  await fs.mkdir(main)
  git(root, ["init", "-q", "--bare", "-b", "main", origin])
  git(main, ["init", "-q", "-b", "main"])
  git(main, ["config", "user.email", "test@example.com"])
  git(main, ["config", "user.name", "Test"])
  for (const folder of ["source/job", "source/keeper", "other"]) await fs.mkdir(path.join(main, folder), { recursive: true })
  await fs.writeFile(path.join(main, "source/job/task.md"), finished ? CARD.replace("status: processing", "status: done") : CARD)
  await fs.writeFile(path.join(main, "source/keeper/task.md"), CARD)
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

// A finished card folds in one write. A live card saves the keeper first, which can bring in main's changes.
const moving = (operation) => fixture({ finished: operation === operations.merge })

export function tests(test) {
test("a track rename recognizes a rejected push that landed before a peer edited the renamed track", async () => {
  const f = await fixture()
  const peer = path.join(path.dirname(f.mine), "peer")
  git(f.main, ["clone", "-q", f.origin, peer])
  git(peer, ["config", "user.email", "test@example.com"])
  git(peer, ["config", "user.name", "Test"])
  const before = git(f.origin, ["rev-parse", "main"])
  const peerText = `${TRACK}\nA peer edited the renamed track.\n`
  let pushes = 0, candidate, remote
  const result = await invoke(f, operations.track, (command, args, options) => {
    const answer = spawnSync(command, args, options)
    if (!args.includes("push")) return answer
    pushes += 1
    if (pushes !== 1) return answer
    assert.equal(answer.status, 0, answer.stderr)
    candidate = git(f.origin, ["rev-parse", "main"])
    git(peer, ["pull", "-q", "--ff-only"])
    writeFileSync(path.join(peer, "renamed", "track.md"), peerText)
    git(peer, ["commit", "-qam", "Edit the renamed track"])
    git(peer, ["push", "-q"])
    remote = git(f.origin, ["rev-parse", "main"])
    return { ...answer, status: 1, stderr: "! [rejected] main -> main (fetch first)" }
  })
  assert.equal(result.commit, undefined, JSON.stringify(result))
  assert.equal(result.from, "source")
  assert.equal(result.to, "renamed")
  assert.equal(pushes, 1, "the published rename is not pushed a second time")
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
  git(f.origin, ["merge-base", "--is-ancestor", candidate, "main"])
  assert.equal(git(f.origin, ["rev-list", "--count", `${before}..main`]), "2")
  assert.equal(git(f.origin, ["ls-tree", "main", "--", "source"]), "")
  const shown = spawnSync("git", ["-C", f.origin, "show", "main:renamed/track.md"], { encoding: "utf8" })
  assert.equal(shown.status, 0, shown.stderr)
  assert.equal(shown.stdout, peerText)
  assert.equal(await fs.readFile(path.join(peer, "renamed", "track.md"), "utf8"), peerText)
  assert.equal(git(peer, ["status", "--porcelain"]), "")
})

for (const [name, operation] of Object.entries(operations)) {
  for (const kind of ["edit", "add", "delete"]) for (const when of ["before", "during"]) {
    test(`${name} move keeps a pushed ${kind} ${when} publication`, async () => {
      const f = await moving(operation)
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
      assert.match(result.commit.reason, /the move was not published/u)
      assert.equal(result.desk_push, undefined)
      assert.notEqual(f.queued, true)
      assert.equal(git(f.mine, ["ls-files", "--", operation.from]), "", "the local move stays staged, not undone")
      assert.notEqual(git(f.mine, ["ls-files", "--", operation.to]), "")
      assert.equal(pushes, when === "during" ? 1 : 0)
      if (kind === "edit" && when === "before") {
        const [cmd, ...args] = result.commit.route_around.steps[0].argv
        const compared = spawnSync(cmd, args, { encoding: "utf8", timeout: 30_000 })
        assert.equal(compared.status, 1, compared.stderr)
        assert.match(compared.stdout, /Already pushed by another session/u)
        assert.match(compared.stdout, /Original notes/u)
        assert.match(result.commit.route_around.steps[1].step, /(?:task|track)_update/u)
        const clean = path.join(path.dirname(f.mine), "retry")
        git(f.main, ["worktree", "add", "-q", "-b", "retry", clean, "origin/main"])
        const retried = await invoke({ mine: clean }, operation)
        assert.equal(retried.commit, undefined, JSON.stringify(retried))
        const [verify, ...read] = result.commit.route_around.published_when.argv
        const tree = spawnSync(verify, read, { encoding: "utf8", timeout: 30_000 })
        assert.equal(tree.status, 0, tree.stderr)
        assert.ok(tree.stdout.includes(`\t${operation.to}/`))
        assert.ok(!tree.stdout.includes(`\t${operation.from}/`))
        assert.equal(git(f.origin, ["show", `main:${operation.to}/${name === "track" ? "job/" : ""}notes.md`]), "Already pushed by another session.")
        assert.equal(git(f.mine, ["show", `:${operation.to}/${name === "track" ? "job/" : ""}notes.md`]), "Original notes.")
      }
    })
  }

  for (const when of ["before", "during"]) test(`${name} move publishes despite an unrelated push ${when} publication`, async () => {
    const f = await moving(operation)
    await change(f.main, "add", "unrelated.md")
    if (when === "before") publish(f)
    let pushes = 0
    const result = await invoke(f, operation, (command, args, options) => {
      if (args.includes("push") && ++pushes === 1 && when === "during") publish(f)
      return spawnSync(command, args, options)
    })
    assert.equal(pushes, when === "during" ? 2 : 1)
    assert.equal(result.commit, undefined, JSON.stringify(result))
    if (name !== "track") assert.equal(result.desk_push, "published")
    assert.equal(git(f.origin, ["show", "main:unrelated.md"]), "Already pushed by another session.")
    assert.equal(git(f.origin, ["show", `main:${operation.to}/${name === "track" ? "job/" : ""}notes.md`]), "Original notes.")
    assert.equal(git(f.origin, ["ls-tree", "main", "--", operation.from]), "")
  })

  test(`${name} move preserves a file pushed only to its destination`, async () => {
    const f = await moving(operation)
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

for (const kind of ["edit", "add", "delete"]) for (const when of ["before", "during"]) {
  test(`a live fold takes in a pushed ${kind} ${when} the keeper save`, async () => {
    const f = await fixture()
    const file = kind === "add" ? "extra.md" : "notes.md"
    await change(f.main, kind, `source/job/${file}`)
    if (when === "before") publish(f)
    let pushes = 0
    const result = await invoke(f, operations.merge, (command, args, options) => {
      if (args.includes("push") && ++pushes === 1 && when === "during") publish(f)
      return spawnSync(command, args, options)
    })
    assert.equal(result.desk_push, "published", JSON.stringify(result))
    assert.equal(result.kept_task.desk_push, "published")
    assert.equal(pushes, when === "during" ? 3 : 2)
    assert.equal(git(f.origin, ["ls-tree", "main", "--", "source/job"]), "")
    const target = `${operations.merge.to}/${file}`
    if (kind === "delete") assert.equal(git(f.origin, ["ls-tree", "main", "--", target]), "")
    else assert.equal(git(f.origin, ["show", `main:${target}`]), "Already pushed by another session.")
  })
}

test("a live fold rechecks after the keeper save and a rejected move push", async () => {
  const f = await fixture()
  let pushes = 0
  const result = await invoke(f, operations.merge, (command, args, options) => {
    if (args.includes("push") && ++pushes === 2) {
      git(f.main, ["pull", "-q", "--ff-only", "origin", "main"])
      git(f.main, ["rm", "-q", "source/job/notes.md"])
      git(f.main, ["commit", "-qm", "Remove the notes"])
      publish(f)
    }
    return spawnSync(command, args, options)
  })
  assert.equal(pushes, 2)
  assert.equal(result.kept_task.desk_push, "published")
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /source\/job\/notes\.md.*the move was not published/u)
  assert.match(git(f.origin, ["show", "main:source/keeper/task.md"]), /Asked for again/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), git(f.main, ["rev-parse", "HEAD"]))
})

const rename = { ...operations.task, input: { track: "source", slug: "job", to_slug: "work" } }
for (const removal of ["archive", "rename", "delete"]) test(`a stale rename names the ${removal} commit that removed the original task`, async () => {
  const f = await fixture()
  if (removal === "delete") git(f.main, ["rm", "-qr", "source/job"])
  else {
    await fs.mkdir(path.join(f.main, "source/_archive"))
    git(f.main, ["mv", "source/job", removal === "archive" ? "source/_archive/job" : "source/elsewhere"])
  }
  git(f.main, ["commit", "-qm", `Another session: ${removal}`])
  const removed = git(f.main, ["rev-parse", "HEAD"])
  if (removal === "archive") {
    git(f.main, ["switch", "-qc", "side"])
    await change(f.main, "add", "source/job/task.md")
    git(f.main, ["switch", "-q", "main"])
    git(f.main, ["merge", "-q", "--no-ff", "-s", "ours", "-m", "Keep the archive", "side"])
  }
  await change(f.main, "add", "unrelated.md")
  publish(f)
  const result = await invoke(f, rename)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /source\/job\/task\.md/u)
  assert.ok(result.commit.reason.includes(removed), result.commit.reason)
  assert.equal(git(f.origin, ["rev-parse", "main"]), git(f.main, ["rev-parse", "HEAD"]))
  assert.equal(git(f.origin, ["ls-tree", "main", "--", "source/work"]), "")
})

test("when the destination card is occupied, the readback still shows the source and its files", async () => {
  const f = await fixture()
  await change(f.main, "add", "other/job/task.md")
  publish(f)
  const result = await invoke(f, operations.task)
  const [cmd, ...argv] = result.commit.route_around.published_when.argv
  const tree = spawnSync(cmd, argv, { encoding: "utf8", timeout: 30_000 })
  assert.equal(tree.status, 0, tree.stderr)
  assert.match(tree.stdout, /source\/job\/notes\.md/u)
  assert.match(tree.stdout, /other\/job\/task\.md/u)
})

for (const expired of [false, true]) test(`a task the default branch never had can still be renamed (expired reflog: ${expired})`, async () => {
  const f = await fixture()
  await fs.mkdir(path.join(f.mine, "source/new"))
  await fs.writeFile(path.join(f.mine, "source/new/task.md"), CARD.replace("Synthetic task", "New work"))
  git(f.mine, ["add", "source/new"])
  git(f.mine, ["commit", "-qm", "Create a task only here"])
  if (expired) git(f.mine, ["reflog", "expire", "--expire=now", "refs/remotes/origin/main"])
  const result = await invoke(f, { ...rename, input: { ...rename.input, slug: "new" } })
  assert.equal(result.desk_push, "published", JSON.stringify(result))
  assert.match(git(f.origin, ["show", "main:source/work/task.md"]), /New work/u)
})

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
  await assert.rejects(invoke(f, operations.task, spawnGit), /somebody committed a change/u)
  assert.equal(advanced, true)
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
  assert.equal(await fs.readFile(path.join(f.mine, "source/job/notes.md"), "utf8"), "Original notes.\n")
})

for (const [name, head] of [["failed read", { status: 1, stdout: "", stderr: "HEAD unavailable" }], ["empty result", { status: 0, stdout: "", stderr: "" }]]) {
  test(`a move stops when it cannot pin the starting HEAD (${name})`, async () => {
    const f = await fixture()
    const spawnGit = (command, args, options) => args.includes("rev-parse") && args.includes("-q") && args.includes("HEAD")
      ? head
      : spawnSync(command, args, options)
    await assert.rejects(invoke(f, operations.task, spawnGit), /can't tell what Git holds/u)
    assert.equal(git(f.mine, ["status", "--porcelain"]), "")
  })
}

test("a move stops when HEAD cannot be read during publication", async () => {
  const f = await fixture()
  let refused = false
  const spawnGit = (command, args, options) => {
    if (args.includes("diff") && args.includes("--name-only") && args.includes("HEAD") && args.includes("other/job")) {
      refused = true
      return { status: 1, stdout: "", stderr: "HEAD unavailable" }
    }
    return spawnSync(command, args, options)
  }
  const remote = git(f.origin, ["rev-parse", "main"])
  const result = await invoke(f, operations.task, spawnGit)
  assert.ok(refused)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /Git could not check whether the checkout changed/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
})

test("a move stops when HEAD advances after the publisher's first race check", async () => {
  const f = await fixture()
  const original = git(f.mine, ["rev-parse", "HEAD"])
  await fs.writeFile(path.join(f.mine, "source/job/notes.md"), "Local work.\n")
  git(f.mine, ["add", "source/job/notes.md"])
  git(f.mine, ["commit", "-qm", "Local work in the moved folder"])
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
  await assert.rejects(invoke(f, operations.task, spawnGit), /somebody committed a change/u)
  assert.equal(advanced, true)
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
    const f = await moving(operation)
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
    assert.equal(raced, when === "during")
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

for (const expired of ["before", "after"]) test(`the move still checks pushed files when remote history expired ${expired} the push`, async () => {
  const f = await fixture()
  await change(f.main, "add", "source/job/extra.md")
  if (expired === "before") git(f.mine, ["reflog", "expire", "--expire=now", "refs/remotes/origin/main"])
  publish(f)
  if (expired === "after") git(f.mine, ["reflog", "expire", "--expire=now", "refs/remotes/origin/main"])
  const result = await invoke(f, operations.task)
  assert.match(result.commit.reason, /source\/job\/extra\.md/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), git(f.main, ["rev-parse", "HEAD"]))
})

for (const edit of [false, true]) test(`a track rename keeps a pushed executable-bit change${edit ? " with a text edit" : ""}`, async () => {
  const f = await fixture()
  const file = "source/track.md"
  if (edit) await change(f.main, "edit", file)
  git(f.main, ["update-index", "--chmod=+x", file])
  git(f.main, ["commit", "-qm", "Change the track file mode"])
  publish(f)
  const result = await invoke(f, operations.track)
  assert.match(result.commit.reason, /source\/track\.md/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), git(f.main, ["rev-parse", "HEAD"]))
  assert.match(git(f.origin, ["ls-tree", "main", "--", file]), /^100755 /u)
})

test("a nested log without a matching task has move-specific recovery", async () => {
  const f = await fixture()
  await change(f.main, "add", "source/job/nested/log.md")
  publish(f)
  const result = await invoke(f, operations.task)
  assert.match(result.commit.reason, /source\/job\/nested\/log\.md/u)
  assert.match(result.commit.route_around.steps[1].step, /staged move.*clean worktree.*task_update/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), git(f.main, ["rev-parse", "HEAD"]))
})

test("a rewind during the push cannot restore the discarded change as a fast-forward", async () => {
  const f = await fixture()
  const original = git(f.main, ["rev-parse", "HEAD"])
  await change(f.main, "edit", "source/job/notes.md")
  publish(f)
  git(f.mine, ["merge", "--ff-only", "origin/main"])
  let pushes = 0
  const result = await invoke(f, operations.task, (command, args, options) => {
    if (args.includes("push") && ++pushes === 1) git(f.origin, ["update-ref", "refs/heads/main", original])
    return spawnSync(command, args, options)
  })
  assert.equal(pushes, 1)
  assert.equal(git(f.origin, ["rev-parse", "main"]), original)
  assert.match(result.commit.reason, /source\/job\/notes\.md/u)
})

for (const step of ["--fork-point", "diff", "reflog", "--is-ancestor"]) test(`a failed ${step} check during a remote rewind cannot publish a move`, async () => {
  const f = await fixture()
  const original = git(f.main, ["rev-parse", "HEAD"])
  await change(f.main, "edit", "source/job/notes.md")
  publish(f)
  const tip = git(f.main, ["rev-parse", "HEAD"])
  git(f.mine, ["merge", "--ff-only", "origin/main"])
  git(f.origin, ["update-ref", "refs/heads/main", original])
  if (step === "reflog" || step === "--is-ancestor") {
    git(f.mine, ["fetch", "origin", "main"])
    git(f.mine, ["reflog", "expire", "--expire=now", "refs/remotes/origin/main"])
  }
  let refused = false
  const result = await invoke(f, operations.task, (command, args, options) => {
    if (args.includes(step) && (step === "reflog" || (args.includes(tip) && (step !== "diff" || args.includes(original))))) {
      refused = true
      return { status: 128, stderr: "unreadable" }
    }
    return spawnSync(command, args, options)
  })
  assert.ok(refused)
  assert.match(result.commit.reason, /Git returned no history or comparison/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), original)
})

test("a reset away from a previously followed remote tip leaves that discarded tip out of a new move", async () => {
  const f = await fixture()
  const original = git(f.main, ["rev-parse", "HEAD"])
  await change(f.main, "edit", "source/job/notes.md")
  publish(f)
  git(f.mine, ["merge", "--ff-only", "origin/main"])
  git(f.mine, ["reset", "--keep", original])
  git(f.origin, ["update-ref", "refs/heads/main", original])
  git(f.mine, ["fetch", "origin", "main"])
  await fs.writeFile(path.join(f.mine, "source/job/notes.md"), "New work after the reset.\n")
  git(f.mine, ["commit", "-qam", "Edit after the reset"])
  const result = await invoke(f, operations.task)
  assert.equal(result.desk_push, "published", JSON.stringify(result))
  assert.equal(git(f.origin, ["show", "main:other/job/notes.md"]), "New work after the reset.")
})

for (const fetched of [0, 1, 2, "expired", "expired with later push"]) test(`a move stops after a remote rewind (${fetched}), but a clean retry works`, async () => {
  const f = await fixture()
  const original = git(f.main, ["rev-parse", "HEAD"])
  await change(f.main, "edit", "source/job/notes.md")
  publish(f)
  git(f.mine, ["fetch", "origin", "main"])
  git(f.mine, ["merge", "--ff-only", "origin/main"])
  git(f.origin, ["update-ref", "refs/heads/main", original])
  if (fetched) git(f.mine, ["fetch", "origin", "main"])
  if (typeof fetched === "string") git(f.mine, ["reflog", "expire", "--expire=now", "refs/remotes/origin/main"])
  if (fetched === 2 || fetched === "expired with later push") {
    const other = path.join(path.dirname(f.mine), "outside")
    git(f.main, ["worktree", "add", "-q", "-b", "outside", other, original])
    await change(other, "add", "unrelated.md")
    git(other, ["push", "-q", "origin", "HEAD:main"])
    git(f.mine, ["fetch", "origin", "main"])
  }
  const remote = git(f.origin, ["rev-parse", "main"])
  const result = await invoke(f, operations.task)
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.match(result.commit.reason, /source\/job\/notes\.md/u)
  assert.equal(git(f.origin, ["rev-parse", "main"]), remote)
  const clean = path.join(path.dirname(f.mine), "retry")
  git(f.main, ["worktree", "add", "-q", "-b", "retry", clean, "origin/main"])
  const retry = await invoke({ mine: clean }, operations.task)
  assert.equal(retry.desk_push, "published", JSON.stringify(retry))
  assert.equal(git(f.origin, ["show", "main:other/job/notes.md"]), "Original notes.")
})
}
