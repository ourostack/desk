import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, readFileSync } from "node:fs"

const plugin = new URL("../../../../../plugins/desk/", import.meta.url)
const read = (file) => readFileSync(new URL(file, plugin), "utf8")

for (const agent of ["worker", "observer"]) {
  test(`Claude ${agent} excludes only structured questions, retaining the inherited tool pool`, () => {
    const frontmatter = read(`agents/${agent}.md`).split("---")[1]
    const field = (name) => frontmatter.match(new RegExp(`^${name}: (.+)$`, "mu"))?.[1]
    assert.deepEqual(JSON.parse(field("disallowedTools") ?? "null"), ["AskUserQuestion"])
    assert.deepEqual(JSON.parse(field("tools")), ["*"])
  })
}

test("plugin settings leave agent selection and host-wide permissions to Claude's profile", () => {
  const settings = existsSync(new URL("settings.json", plugin)) ? JSON.parse(read("settings.json")) : {}
  assert.equal(Object.hasOwn(settings, "permissions"), false)
  assert.equal(Object.hasOwn(settings, "agent"), false)
})
