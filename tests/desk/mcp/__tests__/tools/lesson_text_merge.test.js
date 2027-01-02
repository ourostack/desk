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

test("a lesson conflict shows the two wordings, even at the end of a long shelf", async () => {
  const root = await mkTempRoot("desk-lesson-conflict-")
  const join = (base, main, mine) => joinTexts({ name: "LESSONS.md", base, main, mine, top: root, gitDir: root, spawnGit: spawnSync })
  const first = lesson("Introduction", "Already here. ".repeat(40))
  const old = lesson("Meeting", "Old")
  const theirs = lesson("Meeting", "On the remote")
  const ours = lesson("Meeting", "In this checkout")
  assert.deepEqual(join(shelf([first, old]), shelf([first, theirs]), shelf([first, ours])).clash, { main: theirs, mine: ours })
  assert.deepEqual(join(shelf([old]), shelf([theirs]), shelf([])).clash, { main: theirs, mine: "" })
  assert.deepEqual(join(shelf([old]), shelf([]), shelf([ours])).clash, { main: "", mine: ours })
})

test("adding a lesson keeps remote lesson order and the notes between lessons", async () => {
  const root = await mkTempRoot("desk-lesson-order-")
  const a = lesson("A", "Original")
  const b = lesson("B", "Another")
  const c = lesson("C", "New")
  const main = shelf([b, "Comment about B.", a])
  const result = joinTexts({ name: "LESSONS.md", base: shelf([a, b]), main, mine: shelf([a, b, c]), top: root, gitDir: root, spawnGit: spawnSync })
  assert.equal(result.text, shelf([b, "Comment about B.", a, c]))
})
