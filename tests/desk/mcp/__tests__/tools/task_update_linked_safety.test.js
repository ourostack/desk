import { test, mock } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, appendFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { fixture, git, update } from "./_task_linked_fixture.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { commitAll } from "./_move_fixture.js"
import { cleanLinkedCard } from "../../../../../plugins/desk/mcp/src/util/linked-card.js"
import { prepareLinkedUpdate, prepareLinkedTrack, commitLinkedUpdate } from "../../../../../plugins/desk/mcp/src/tools/task-linked-card.js"
import { prepareMoveEdit } from "../../../../../plugins/desk/mcp/src/runtime/worktree-publication.js"

test("task_update publishes the captured linked target from a feature checkout", async () => {
  const { root, target } = await fixture()
  const remote = path.join(await mkTempDeskRoot(), "origin.git")
  git(root, "init", "-q", "--bare", "-b", "main", remote)
  git(root, "branch", "-M", "main")
  git(root, "remote", "add", "origin", remote)
  git(root, "push", "-q", "-u", "origin", "main")
  git(root, "remote", "set-head", "origin", "main")
  git(root, "switch", "-qc", "feature")
  const result = await update(root)
  assert.equal(result.status, "updated", JSON.stringify(result))
  assert.equal(git(remote, "show", "main:shared.md"), await fs.readFile(target, "utf8"))
  assert.equal(git(root, "status", "--short"), "")
})

test("task_update commits its captured track row, not a later disk edit", async () => {
  const { root } = await fixture(), track = path.join(root, "t", "track.md")
  let edited = false
  const spawnGit = (cmd, args, options) => {
    const answer = spawnSync(cmd, args, options)
    if (!edited && args.includes("hash-object") && args.includes("-w")) {
      appendFileSync(track, "\nOther track commentary\n")
      edited = true
    }
    return answer
  }
  assert.equal((await update(root, { status: "processing" }, spawnGit)).status, "updated")
  assert.match(git(root, "show", "HEAD:t/track.md"), /processing/u)
  assert.doesNotMatch(git(root, "show", "HEAD:t/track.md"), /Other track commentary/u)
  assert.match(await fs.readFile(track, "utf8"), /Other track commentary/u)
})

test("task_update leaves a track edit made while writing its linked target alone", async (t) => {
  const { root, target } = await fixture(), track = path.join(root, "t", "track.md")
  const realTarget = await fs.realpath(target)
  const rename = fs.rename
  const handle = mock.method(fs, "rename", async (from, to) => {
    await rename(from, to)
    if (to === realTarget) appendFileSync(track, "\nTrack edit during target write\n")
  })
  t.after(() => handle.mock.restore())
  const result = await update(root, { status: "processing" })
  assert.equal(result.status, "updated", JSON.stringify(result))
  assert.match(result.track_row_note, /another writer changed/u)
  assert.match(await fs.readFile(track, "utf8"), /Track edit during target write/u)
  assert.doesNotMatch(git(root, "show", "HEAD:t/track.md"), /Track edit during target write|processing/u)
  assert.match(git(root, "show", "HEAD:shared.md"), /status: processing/u)
})

for (const kind of ["link", "text", "branch"]) {
  test(`task_update refuses a ${kind} change during linked admission`, async () => {
    const { root, card, target } = await fixture(), head = git(root, "rev-parse", "HEAD")
    let changed = false
    const spawnGit = (cmd, args, options) => {
      const answer = spawnSync(cmd, args, options)
      if (!changed && (kind === "branch" ? args.includes("--show-prefix") : args.includes("hash-object") && !args.includes("-w"))) {
        if (kind === "link") {
          unlinkSync(card)
          writeFileSync(card, readFileSync(target))
        } else if (kind === "text") appendFileSync(target, "\nAdmission race\n")
        else git(root, "switch", "-qc", "other")
        changed = true
      }

      return answer
    }
    await assert.rejects(update(root, {}, spawnGit), /Nothing was written/iu)
    assert.equal(changed, true)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.doesNotMatch(await fs.readFile(target, "utf8"), /Linked update/u)
  })
}

for (const kind of ["repository", "status", "index", "head", "prefix"]) {
  test(`task_update refuses when Git cannot read linked ${kind} safety`, async () => {
    const { root, target } = await fixture(), before = await fs.readFile(target, "utf8")
    const spawnGit = (cmd, args, options) => {
      const match = kind === "repository" ? args.includes("--is-inside-work-tree") && options.env?.LC_ALL === "C"
        : kind === "status" ? args.includes("status") && args.includes("shared.md")
          : kind === "index" ? args.includes("ls-files") && args.includes("shared.md")
            : kind === "head" ? args.includes("ls-tree") && args.includes("shared.md")
              : args.includes("--show-prefix")
      return match ? { status: 1, stdout: "", stderr: "unreadable" } : spawnSync(cmd, args, options)
    }
    await assert.rejects(update(root, {}, spawnGit), /Nothing was written/iu)
    assert.equal(await fs.readFile(target, "utf8"), before)
  })
}

for (const kind of ["hash", "stage", "index-lock", "branch", "commit"]) {
  test(`task_update reports a linked ${kind} failure without committing other text`, async () => {
    const { root, target } = await fixture(), head = git(root, "rev-parse", "HEAD")
    let reached = false
    const spawnGit = (cmd, args, options) => {
      const match = kind === "hash" ? args.includes("hash-object") && args.includes("-w")
        : kind === "stage" ? args.includes("update-index") && args.includes("--index-info")
          : kind === "index-lock" ? args.includes("--git-path") && args.includes("index")
            : kind === "branch" ? args.includes("symbolic-ref") && readFileSync(target, "utf8").includes("Linked update")
              : args.includes("commit-tree")
      if (match) { reached = true; return { status: 1, stdout: "", stderr: "injected failure" } }
      return spawnSync(cmd, args, options)
    }
    const result = await update(root, {}, spawnGit)
    assert.equal(reached, true)
    assert.equal(result.status, "commit_failed", JSON.stringify(result))
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.match(await fs.readFile(target, "utf8"), /Linked update/u)
    assert.ok(result.commit.route_around)
  })
}

for (const companion of ["track", "log"]) {
  test(`task_update refuses a linked target that is also its ${companion}`, async () => {
    const { root, card, target } = await fixture()
    const file = companion === "track" ? path.join(root, "t", "track.md") : path.join(root, "t", "job", "log.md")
    await fs.copyFile(target, file)
    await fs.unlink(card)
    await fs.symlink(path.relative(path.dirname(card), file), card)
    commitAll(root)
    const before = await fs.readFile(file, "utf8")
    await assert.rejects(update(root), /also a track table or task log.*Nothing was written/iu)
    assert.equal(await fs.readFile(file, "utf8"), before)
  })
}

test("linked admission keeps non-Git desks working and refuses an external file", async () => {
  const root = await mkTempDeskRoot(), target = path.join(root, "shared.md"), card = path.join(root, "task.md")
  await fs.writeFile(target, "Card\n")
  await fs.symlink("shared.md", card)
  const refuse = ({ reason }) => new Error(reason)
  assert.equal(await cleanLinkedCard({ file: card, root, spawnGit: spawnSync, refuse }), null)
  assert.equal(await prepareLinkedUpdate({ file: card, deskRoot: root, trackFile: path.join(root, "track.md"), admission: null, spawnGit: spawnSync }), null)
  const f = await fixture()
  await fs.unlink(f.card)
  await fs.symlink(target, f.card)
  await assert.rejects(cleanLinkedCard({ file: f.card, root: f.root, spawnGit: spawnSync, refuse }), /inside this desk/u)
})

test("linked track planning leaves missing and unchanged rows alone and reports unreadable text", async () => {
  const { root, card } = await fixture(), trackFile = path.join(root, "t", "track.md")
  const linked = await prepareLinkedUpdate({ file: card, deskRoot: root, trackFile, admission: null, spawnGit: spawnSync })
  const prepare = () => prepareLinkedTrack({ linked, trackFile, slug: "job", status: "drafting", spawnGit: spawnSync })
  assert.equal(await prepare(), null)
  await fs.unlink(trackFile)
  assert.equal(await prepare(), null)
  await fs.writeFile(trackFile, Buffer.from([0xff]))
  await assert.rejects(prepare(), { code: "fm_invalid_utf8" })
})

test("task_update handles a linked target stored with unfiltered Windows line endings", async () => {
  const { root, target } = await fixture()
  git(root, "config", "core.autocrlf", "false")
  await fs.writeFile(target, (await fs.readFile(target, "utf8")).replace(/\r?\n/gu, "\r\n"))
  commitAll(root)
  git(root, "config", "core.autocrlf", "true")
  assert.equal((await update(root)).status, "updated")
  assert.equal(git(root, "show", "HEAD:shared.md"), await fs.readFile(target, "utf8"))
})

for (const kind of ["companion", "companion-read", "empty-stage-error"]) {
  test(`linked commit reports ${kind} failure and preserves the captured update`, async () => {
    const { root, card, target } = await fixture(), trackFile = path.join(root, "t", "track.md")
    const linked = await prepareLinkedUpdate({ file: card, deskRoot: root, trackFile, admission: null, spawnGit: spawnSync })
    const text = linked.text + "\nCaptured update\n"
    await fs.writeFile(target, text)
    const spawnGit = (cmd, args, options) => {
      const match = kind === "companion" ? args.includes("add")
        : kind === "companion-read" ? args.includes("ls-files") && args.includes("unrelated.md")
          : args.includes("update-index") && args.includes("--index-info")
      return match ? { status: 1, stdout: "", stderr: kind === "empty-stage-error" ? "" : "injected failure" } : spawnSync(cmd, args, options)
    }
    const result = await commitLinkedUpdate({ linked, text, track: null, companions: kind === "empty-stage-error" ? [] : ["unrelated.md"], message: "task_update: t/job", card: "t/job", deskRoot: root, spawnGit })
    assert.equal(result.commit.status, "failed")
    assert.match(result.commit.reason, /written but not committed/u)
    assert.equal(await fs.readFile(target, "utf8"), text)
    for (const step of result.commit.route_around.steps) {
      for (const argv of typeof step.argv[0] === "string" ? [step.argv] : step.argv) {
        assert.equal(spawnSync(argv[0], argv.slice(1), { encoding: "utf8" }).status, 0)
      }
    }
  })
}

test("linked commit includes a clean staged companion without rereading the target", async () => {
  const { root, card, target } = await fixture(), trackFile = path.join(root, "t", "track.md")
  const linked = await prepareLinkedUpdate({ file: card, deskRoot: root, trackFile, admission: null, spawnGit: spawnSync })
  const text = linked.text + "\nCaptured update\n"
  await fs.writeFile(target, text)
  await fs.appendFile(path.join(root, "unrelated.md"), "Own companion\n")
  const result = await prepareMoveEdit({ head: linked.head, base: null }, () =>
    commitLinkedUpdate({ linked, text, track: null, companions: ["unrelated.md"], message: "task_update: t/job", card: "t/job", deskRoot: root, spawnGit: spawnSync }))
  assert.equal(result.commit, undefined)
  assert.match(git(root, "show", "HEAD:unrelated.md"), /Own companion/u)
})
