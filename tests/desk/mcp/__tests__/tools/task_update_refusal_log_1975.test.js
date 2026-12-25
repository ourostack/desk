// #1975: a refused task_update that carries a log must not append that log.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { task_update, task_create } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { mkTrack } from "./_move_fixture.js"

test("a refused call with a log leaves no log entry; the corrected call logs once", async () => {
  const root = await mkTempDeskRoot()
  await mkTrack(root, "t", { rows: ["job"] })
  await task_create({ deskRoot: root, input: { track: "t", slug: "job", title: "Job" } })
  const logFile = path.join(root, "t", "job", "log.md")
  const count = () => (existsSync(logFile) ? (readFileSync(logFile, "utf8").match(/one intake/g) ?? []).length : 0)
  const input = { track: "t", slug: "job", status: "processing", log: "one intake", frontmatter: { signoff: "accepted" } }
  await assert.rejects(task_update({ deskRoot: root, input, schedulePush: () => {} }), /written by the task tools/)
  assert.equal(count(), 0)
  const { frontmatter, ...corrected } = input
  await task_update({ deskRoot: root, input: corrected, schedulePush: () => {} })
  assert.equal(count(), 1)
})
