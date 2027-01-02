import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, appendFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { commitAll, initGit, mkTrack } from "./_move_fixture.js"

function git(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

async function fixture() {
  const root = await mkTempDeskRoot()
  initGit(root)
  await mkTrack(root, "t", { rows: ["job"] })
  await task_create({ deskRoot: root, input: { track: "t", slug: "job", title: "Job", body: "Original body" } })
  const card = path.join(root, "t", "job", "task.md"), target = path.join(root, "shared.md")
  await fs.rename(card, target)
  await fs.symlink("../../shared.md", card)
  await fs.writeFile(path.join(root, "unrelated.md"), "Original other work\n")
  commitAll(root)
  return { root, card, target }
}

const update = (root, input = {}, spawnGit = spawnSync) => task_update({
  deskRoot: root, input: { track: "t", slug: "job", note: "Linked update", ...input }, spawnGit, schedulePush: () => {},
})

for (const input of [{}, { status: "processing" }, { step: { id: "build", depends_on: [] } }]) {
  test(`task_update commits linked text with ${Object.keys(input)[0] ?? "a note"}`, async () => {
    const { root, card, target } = await fixture()
    await fs.appendFile(path.join(root, "unrelated.md"), "Staged other work\n")
    git(root, "add", "unrelated.md")
    const other = git(root, "show", ":unrelated.md")
    const result = await update(root, input)
    assert.equal(result.status, "updated", JSON.stringify(result))
    assert.equal(result.commit, undefined)
    assert.equal(git(root, "show", "HEAD:shared.md"), await fs.readFile(target, "utf8"))
    assert.match(git(root, "show", "HEAD:shared.md"), /Linked update/u)
    assert.equal(path.normalize(await fs.readlink(card)), path.normalize("../../shared.md"))
    assert.equal(git(root, "show", "HEAD:unrelated.md"), "Original other work\n")
    assert.equal(git(root, "show", ":unrelated.md"), other)
    assert.equal(git(root, "status", "--short"), "M  unrelated.md\n")
    assert.deepEqual(git(root, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").trim().split("\n").sort(),
      input.status ? ["shared.md", "t/track.md"] : ["shared.md"])
  })
}

test("task_update refuses a staged track edit before changing a linked task's status", async () => {
  const { root, target } = await fixture()
  const track = path.join(root, "t", "track.md")
  await fs.appendFile(track, "\nOther track commentary\n")
  git(root, "add", "t/track.md")
  const before = await fs.readFile(target, "utf8"), staged = git(root, "show", ":t/track.md")
  await assert.rejects(update(root, { status: "processing" }), /track.*Nothing was written/iu)
  assert.equal(await fs.readFile(target, "utf8"), before)
  assert.equal(await fs.readFile(track, "utf8"), staged)
  assert.equal(git(root, "show", ":t/track.md"), staged)
  assert.doesNotMatch(git(root, "show", "HEAD:shared.md"), /Linked update/u)
})

for (const kind of ["dirty", "staged", "untracked", "assume-unchanged", "skip-worktree", "outside"]) {
  test(`task_update refuses a ${kind} linked target before writing the card, track or log`, async () => {
    const { root, card, target } = await fixture()
    let kept = target
    if (kind === "outside") {
      kept = path.join(await mkTempDeskRoot(), "shared.md")
      await fs.copyFile(target, kept)
      await fs.unlink(card)
      await fs.symlink(kept, card)
      commitAll(root)
    } else if (kind === "untracked") {
      git(root, "rm", "--cached", "shared.md")
      git(root, "commit", "-qm", "Stop tracking target")
    } else {
      if (["assume-unchanged", "skip-worktree"].includes(kind)) git(root, "update-index", `--${kind}`, "shared.md")
      await fs.appendFile(target, "\nOther work\n")
      if (kind === "staged") git(root, "add", "shared.md")
    }
    const before = await fs.readFile(kept, "utf8"), track = await fs.readFile(path.join(root, "t", "track.md"), "utf8")
    const head = git(root, "rev-parse", "HEAD"), index = git(root, "ls-files", "-s"), status = git(root, "status", "--short")
    await assert.rejects(update(root, { status: "processing", log: "Must not be appended" }),
      kind === "outside" ? /symbolic link.*outside the desk/iu : /linked.*Nothing was written/iu)
    assert.equal(await fs.readFile(kept, "utf8"), before)
    assert.equal(await fs.readFile(path.join(root, "t", "track.md"), "utf8"), track)
    await assert.rejects(fs.access(path.join(root, "t", "job", "log.md")), { code: "ENOENT" })
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "ls-files", "-s"), index)
    assert.equal(git(root, "status", "--short"), status)
  })
}

for (const staged of [false, true]) {
  test(`task_update leaves a concurrent ${staged ? "staged" : "disk"} target edit out of its commit`, async () => {
    const { root, target } = await fixture()
    let edited = false
    const spawnGit = (cmd, args, options) => {
      const answer = spawnSync(cmd, args, options)
      if (!edited && args.includes("hash-object") && args.includes("-w") && options.input?.includes("Linked update")) {
        appendFileSync(target, "\nConcurrent other work\n")
        if (staged) git(root, "add", "shared.md")
        edited = true
      }
      return answer
    }
    const result = await update(root, {}, spawnGit)
    assert.equal(edited, true)
    assert.match(await fs.readFile(target, "utf8"), /Concurrent other work/u)
    if (staged) {
      assert.equal(result.status, "commit_failed", JSON.stringify(result))
      assert.match(git(root, "show", ":shared.md"), /Concurrent other work/u)
      assert.doesNotMatch(git(root, "show", "HEAD:shared.md"), /Linked update|Concurrent other work/u)
    } else {
      assert.equal(result.status, "updated", JSON.stringify(result))
      assert.match(git(root, "show", "HEAD:shared.md"), /Linked update/u)
      assert.doesNotMatch(git(root, "show", "HEAD:shared.md"), /Concurrent other work/u)
      assert.equal(git(root, "status", "--short"), " M shared.md\n")
    }
  })
}
