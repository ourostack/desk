import { test } from "node:test"
import { strict as assert } from "node:assert"
import { readFileSync, readdirSync } from "node:fs"

const folder = new URL("../../../../../plugins/desk/docs/work/", import.meta.url)

// Git merges by line: two rules in one long line conflict even when they agree.
test("the rules of work stay in short paragraphs, so that two changes to different rules merge", () => {
  for (const file of readdirSync(folder)) {
    for (const [index, line] of readFileSync(new URL(file, folder), "utf8").split("\n").entries()) {
      assert.ok(line.length <= 500, `${file}:${index + 1} has ${line.length} characters: start a new paragraph, or give the rule its own file`)
    }
  }
})
