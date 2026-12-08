// Verifies the shipped mdbase v0.3.0 schema pack and Obsidian Bases view template stay
// parseable and aligned with Desk's canonical lifecycle states and merge strategies.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import matter from "gray-matter"
import yaml from "js-yaml"
import { LIFECYCLE_STATES } from "../../../../../plugins/desk/mcp/src/desk/lifecycle.js"
import { DESK_FRONTMATTER_MERGE_STRATEGIES } from "../../../../../plugins/desk/mcp/src/util/frontmatter-merge.js"

const repoRoot = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))
const templateRoot = path.join(repoRoot, "plugins", "desk", "templates", "mdbase")

test("mdbase.yaml declares spec_version 0.3.0 and mirrors Desk's frontmatter merge strategies", () => {
  const mdbase = yaml.load(readFileSync(path.join(templateRoot, "mdbase.yaml"), "utf8"))
  assert.equal(mdbase.spec_version, "0.3.0")
  assert.equal(mdbase.types_folder, "_types")
  assert.deepEqual(mdbase.settings.concurrency.fields, DESK_FRONTMATTER_MERGE_STRATEGIES)
})

test("_types/task.md and _types/track.md parse cleanly and match Desk's lifecycle states", () => {
  const taskType = matter(readFileSync(path.join(templateRoot, "_types", "task.md"), "utf8"), {})
  assert.equal(taskType.data.name, "task")
  assert.deepEqual(taskType.data.fields.status.values, [...LIFECYCLE_STATES])
  assert.equal(taskType.data.fields.artifacts.merge, "union")
  assert.equal(taskType.data.fields.bridge_sessions.merge, "union")
  assert.equal(taskType.data.fields.updated.merge, "max")
  assert.equal(taskType.data.fields.status.merge, "conflict")

  const trackType = matter(readFileSync(path.join(templateRoot, "_types", "track.md"), "utf8"), {})
  assert.equal(trackType.data.name, "track")
  assert.equal(trackType.data.fields.scope.max_length, 240)
  assert.deepEqual(trackType.data.fields.status.values, ["active", "closed"])
  assert.equal(trackType.data.fields.operating_files.merge, "union")
})

test("desk-board.base parses as valid Obsidian Bases YAML grouping active tasks by status and sorting by track and updated", () => {
  const board = yaml.load(readFileSync(path.join(templateRoot, "desk-board.base"), "utf8"))
  assert.ok(Array.isArray(board.views) && board.views.length >= 2)
  const statusView = board.views[0]
  assert.equal(statusView.groupBy.property, "status")
  assert.deepEqual(statusView.sort.map((s) => s.property), ["track", "updated"])
})
