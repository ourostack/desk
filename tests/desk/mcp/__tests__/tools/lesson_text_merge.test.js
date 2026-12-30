import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { joinTexts, writeEnded } from "../../../../../plugins/desk/mcp/src/util/newer-text.js"

const shelf = (lines, intro = "Shelf") => `# ${intro}\n\n## Lessons\n\n${lines.join("\n")}\n`
const lesson = (topic, body) => `- **${topic}.** ${body} (2026-01-01)`

test("lesson text merges preserve additions, removals and matching edits", async () => {
  const root = await mkTempRoot("desk-lesson-merge-")
  const join = (base, main, mine) => joinTexts({ name: "LESSONS.md", base, main, mine, top: root, gitDir: root, spawnGit: spawnSync })
  const a = lesson("A", "Original")
  const b = lesson("B", "Another")
  const changed = lesson("A", "Changed")
  const removed = join(shelf([a, b]), shelf([a, b]), shelf([b]))
  assert.doesNotMatch(removed.text, /Original/u)
  assert.match(removed.text, /Another/u)
  const retained = join(shelf([a]), shelf([a, b]), shelf([a]))
  assert.match(retained.text, /Another/u)
  assert.match(join(shelf([a]), shelf([changed]), shelf([changed])).text, /Changed/u)
  assert.ok(join(shelf([a]), shelf([a, a]), shelf([a, b])).clash)
  assert.ok(join(null, shelf([a], "First"), shelf([b], "Other")).clash)
  assert.ok(join(shelf([a], "Old"), shelf([a], "First"), shelf([b], "Other")).clash)
  assert.ok(joinTexts({ name: "other.md", base: "old\n", main: "one\n", mine: "two\n", top: root, gitDir: root, spawnGit: spawnSync }).clash)
  writeEnded(path.join(root, "LESSONS.md"))
})
