import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { git, makeDesk, makeHome, personEnv, uncommittedChanges } from "../../../../blackbox/lib/world.mjs"
import { mkTempRoot } from "../_temp_roots.js"

test("a dirty black-box desk reports Git's two status columns and relative names, never file contents", async () => {
  const root = await mkTempRoot("blackbox-git-")
  const env = personEnv(makeHome(root))
  const { desk } = makeDesk({ root, env })
  assert.equal(uncommittedChanges(desk, env), "")
  fs.appendFileSync(path.join(desk, "AGENTS.md"), "PRIVATE\n")
  fs.writeFileSync(path.join(desk, "staged.md"), "PRIVATE\n")
  git(desk, ["add", "--", "staged.md"], env)
  fs.writeFileSync(path.join(desk, "draft.md"), "PRIVATE\n")
  assert.equal(uncommittedChanges(desk, env), "the desk was left with uncommitted changes:\n M AGENTS.md\nA  staged.md\n?? draft.md")
})

test("an unreadable black-box checkout is not reported as clean and exposes no local paths", async () => {
  const root = await mkTempRoot("blackbox-git-")
  const message = uncommittedChanges(path.join(root, "missing"), personEnv(makeHome(root)))
  assert.match(message, /git status failed/u)
  assert.ok(!message.includes(root))
})
