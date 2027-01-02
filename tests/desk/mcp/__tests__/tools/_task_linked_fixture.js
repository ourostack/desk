import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { commitAll, initGit, mkTrack } from "./_move_fixture.js"

export function git(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

export async function fixture() {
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

export const update = (root, input = {}, spawnGit = spawnSync) => task_update({
  deskRoot: root, input: { track: "t", slug: "job", note: "Linked update", ...input }, spawnGit, schedulePush: () => {},
})
