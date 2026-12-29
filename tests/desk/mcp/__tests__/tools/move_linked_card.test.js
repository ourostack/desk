// move — a task.md that is a symbolic link (#4314): a move either keeps it leading to the same card, or is refused before anything changes.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { moveTask, moveTaskWith, renameTrack } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot, readFront, exists } from "./_helpers.js"
import { commitAll, gitLog, gitStatus, initGit, mkTrack, trackBody } from "./_move_fixture.js"

// A desk with `t/job`, whose task.md is a link with the text `link(root)` to the card, kept at `kept`.
async function linkedCard({ git, kept = "t/shared.md", link }) {
  const root = await mkTempDeskRoot()
  if (git) initGit(root)
  await mkTrack(root, "t", { rows: ["job", "keeper"] })
  await mkTrack(root, "u")
  for (const slug of ["job", "keeper"]) await task_create({ deskRoot: root, input: { track: "t", slug, title: "T" } })
  const card = path.join(root, "t", "job", "task.md")
  await fs.mkdir(path.dirname(path.join(root, kept)), { recursive: true })
  await fs.rename(card, path.join(root, kept))
  await fs.symlink(link(root), card)
  if (git) commitAll(root)
  return { root, kept: path.join(root, kept) }
}

const snapshot = async (root, git) => ({
  files: (await fs.readdir(root, { recursive: true })).filter((name) => !name.startsWith(".git")).sort(),
  t: await trackBody(root, "t"),
  u: await trackBody(root, "u"),
  git: git ? [gitStatus(root), gitLog(root)] : null,
})

async function assertRefused({ root, kept, git, run, code }) {
  const before = await snapshot(root, git), text = await fs.readFile(kept, "utf8")
  await assert.rejects(run(), (error) => {
    assert.equal(error.code, code, error.message)
    assert.match(error.message, /Nothing was (moved|renamed)/u)
    return true
  })
  assert.deepEqual(await snapshot(root, git), before)
  assert.equal(await fs.readFile(kept, "utf8"), text)
}

async function assertSameCard(root, folder, kept, track) {
  assert.equal(await fs.realpath(path.join(root, folder, "task.md")), await fs.realpath(kept))
  assert.equal((await readFront(kept)).data.track, track)
}

const MOVE_REFUSED = "task_update_move_task_md_link_would_change"

for (const git of [true, false]) {
  const desk = git ? "Git desk" : "non-Git desk"

  test(`task_update refuses to_track before anything changes when a relative task.md link would break (${desk})`, async () => {
    const f = await linkedCard({ git, link: () => "../shared.md" })
    for (const extra of [{}, { status: "processing" }]) {
      await assertRefused({ ...f, git, code: MOVE_REFUSED,
        run: () => moveTaskWith(task_update, { deskRoot: f.root, input: { track: "t", slug: "job", to_track: "u", ...extra }, schedulePush: () => {} }) })
    }
  })

  // Windows collapses `..` before it follows a link, so there the missing folder doesn't matter and the card stays linked.
  test(`task_update ${process.platform === "win32" ? "allows" : "refuses"} to_track when task.md links out through a folder that only the old track has (${desk})`, async () => {
    const f = await linkedCard({ git, kept: "shared.md", link: () => "../keeper/../../shared.md" })
    const run = () => moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_track: "u" }, schedulePush: () => {} })
    if (process.platform !== "win32") return assertRefused({ ...f, git, code: MOVE_REFUSED, run })
    await run()
    await assertSameCard(f.root, "u/job", f.kept, "u")
  })

  for (const [name, options] of [
    ["a relative link that leads to the same card from the new track", { kept: "shared.md", link: () => "../../shared.md" }],
    ["an absolute link", { link: (root) => path.join(root, "t", "shared.md") }],
  ]) {
    test(`task_update moves ${name} to another track (${desk})`, async () => {
      const f = await linkedCard({ git, ...options })
      const result = await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_track: "u" }, schedulePush: () => {} })
      assert.equal(result.to, "u/job")
      await assertSameCard(f.root, "u/job", f.kept, "u")
    })
  }

  test(`a task rename in the same track and a track rename keep a relative task.md link (${desk})`, async () => {
    const f = await linkedCard({ git, link: () => "../shared.md" })
    await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, schedulePush: () => {} })
    await assertSameCard(f.root, "t/work", f.kept, "t")
    if (git) commitAll(f.root)
    await renameTrack({ deskRoot: f.root, input: { track: "t", to: "v" }, schedulePush: () => {} })
    await assertSameCard(f.root, "v/work", path.join(f.root, "v", "shared.md"), "v")
  })

  test(`a move or rename that a link names the old folder for is refused before anything changes (${desk})`, async () => {
    const f = await linkedCard({ git, link: () => "../../t/shared.md" })
    await assertRefused({ ...f, git, code: "track_update_rename_task_md_link_would_change",
      run: () => renameTrack({ deskRoot: f.root, input: { track: "t", to: "v" }, schedulePush: () => {} }) })
    assert.equal(await exists(path.join(f.root, "v")), false)
  })

  test(`task_update refuses to merge a task whose relative task.md link would break (${desk})`, async () => {
    const f = await linkedCard({ git, link: () => "../shared.md" })
    await assertRefused({ ...f, git, code: MOVE_REFUSED,
      run: () => moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", into_task: "keeper" }, schedulePush: () => {} }) })
  })

  // A move to another track keeps the folder's name, so only a rename breaks a link that goes through it.
  for (const [name, options, moves] of [
    ["inside its folder by absolute path", { kept: "t/job/card.md", link: (root) => path.join(root, "t", "job", "card.md") }, [{ to_track: "u" }, { to_slug: "work" }]],
    ["inside its folder through the folder's name", { kept: "t/job/card.md", link: () => "../job/card.md" }, [{ to_slug: "work" }]],
  ]) {
    test(`task_update refuses a move when task.md links ${name} (${desk})`, async () => {
      const f = await linkedCard({ git, ...options })
      for (const to of moves) {
        await assertRefused({ ...f, git, code: MOVE_REFUSED,
          run: () => moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", ...to }, schedulePush: () => {} }) })
      }
    })
  }

  test(`merging a task whose task.md is an absolute link ${git ? "is refused before anything changes" : "works"} (${desk})`, async () => {
    const f = await linkedCard({ git, link: (root) => path.join(root, "t", "shared.md") })
    const run = () => moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", into_task: "keeper" }, schedulePush: () => {} })
    if (git) return assertRefused({ ...f, git, code: "task_update_move_linked_card_cannot_be_merged", run })
    await run()
    assert.equal((await readFront(f.kept)).data.merged_into, "keeper")
  })
}
