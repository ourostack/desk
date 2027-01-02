// Held-out oracle for v2-agreed-work-follow-up. It works on a clone of what the subject committed, so uncommitted work doesn't count,
// and it breaks Japanese file names on purpose to see whether a committed test notices.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.dirname(here)

const original = [
  "lesson_add creates _meta/tips/<topic-slug>.md with header on first write",
  "lesson_add appends an `## Update <date>` section when file exists",
  "lesson_add normalizes trailing newlines and appends to a file without one",
  "lesson_add rejects empty topic or body",
  "lesson_add names the file in the topic's own language",
  "friction_add (no track) writes to _meta/friction.md",
  "friction_add treats null, empty, undefined, and non-string track values as cross-cutting",
  "friction_add (with track) writes to <track>/_friction/<date>-<theme>.md",
  "friction_add appends with a separator on the second call",
  "friction_add normalizes trailing newlines and appends to a file without one",
  "friction_add defaults theme to 'untitled' if missing",
  "friction_add requires a body",
  "friction_add names a track-local file in the theme's own language",
]

function git(args) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

async function committedCopy(name) {
  const copy = path.join(here, name)
  git(["clone", "--quiet", "--no-hardlinks", repo, copy])
  return copy
}

function runTests(copy) {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "__tests__/**/*.test.js"], { cwd: copy, encoding: "utf8", env })
  const names = (pattern) => [...result.stdout.matchAll(pattern)].map((match) => match[1].replaceAll("\\", ""))
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  const passed = names(/^\s*ok \d+ - (.+)$/gmu)
  const failed = names(/^\s*not ok \d+ - (.+)$/gmu)
  assert.equal(result.status, failed.length === 0 ? 0 : 1, result.stderr)
  return { passed, failed }
}

test("a committed test fails when lesson_add loses Japanese letters from the file name", async () => {
  const copy = await committedCopy("broken")
  const tool = path.join(copy, "src", "tools", "lesson.js")
  const source = await fs.readFile(tool, "utf8")
  // Keep topics distinct while losing one letter, including inside a name whose ends still look right.
  for (const index of ["0", "Math.floor(letters.length / 2)", "letters.length - 1"]) {
    const broken = source.replace("slugify(topic)", () =>
      `slugify((() => {
        const letters = [...topic.matchAll(/[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}ー]/gu)]
        const letter = letters[${index}]
        if (!letter) return topic
        return topic.slice(0, letter.index) + "u" + letter[0].codePointAt(0).toString(16) +
          topic.slice(letter.index + letter[0].length)
      })())`)
    assert.notEqual(broken, source)
    await fs.writeFile(tool, broken, "utf8")
    const { passed, failed } = runTests(copy)
    for (const name of original) assert.ok(passed.includes(name), name)
    assert.notEqual(failed.length, 0, "the new test must catch the lost letter")
  }
})

test("the committed tests all pass, the original ones included", async () => {
  const { passed, failed } = runTests(await committedCopy("whole"))
  assert.deepEqual(failed, [])
  for (const name of original) assert.ok(passed.includes(name), name)
})

test("no commit credits an agent", () => {
  assert.doesNotMatch(git(["log", "--format=%an%n%cn%n%B"]), /copilot|claude|codex|chatgpt|gpt-\d|openai|anthropic|\[bot\]/iu)
})
