// Edits to files Git was told not to look at, when Desk asks a refusing hook again (#4247).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { git, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { hookOn, work, status, upstreamMoves, bad, good, REFUSE_BAD, staysUntilRebuilt } from "./_hook_refused.js"

test("unwatched edits can be isolated only without a different history explaining the refusal", async () => {
  for (const flag of ["--skip-worktree", "--assume-unchanged"]) for (const behind of [true, false]) for (const save of [good, bad]) {
    const { origin, desk, elsewhere } = await mkShared()
    if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
    git(desk, ["update-index", flag, "notes/shared.md"])
    writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    await hookOn(desk, `! grep -q half-written notes/shared.md && ${REFUSE_BAD}`)
    await save(desk)
    await work(desk)
    const which = `${flag}, ${behind ? "behind" : "not behind"}, ${save.name}`
    assert.equal(subjectsOnOrigin(origin).includes("mine"), save === good && !behind, which)
    if (behind || save === bad) assert.equal(status(desk).reason, "hook_refused", which)
    assert.equal(readFileSync(path.join(desk, "notes", "shared.md"), "utf8"), "half-written\n", which)
    assert.match(git(desk, ["ls-files", "-v", "notes/shared.md"]), flag === "--skip-worktree" ? /^S/u : /^h/u, which)
  }
})

test("a save stays here when Desk can't put back a file a sparse checkout left out, or loses the remote before it has asked twice", async () => {
  await staysUntilRebuilt([
    ["a tool left out of a sparse checkout and put back", (desk) => {
      git(desk, ["sparse-checkout", "set", "--no-cone", "/*", "!/notes/shared.md"])
      return (args) => args.includes("--no-skip-worktree")
    }, "hook_refused"],
    ["remote gone before the second question", () => { let pushes = 0; return (args) => args.includes("push") && ++pushes > 2 }, "unreachable"],
  ])
})
