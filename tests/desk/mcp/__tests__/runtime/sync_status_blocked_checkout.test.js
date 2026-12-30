import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { commit, git, instantClock, mkShared, write } from "./_sync_delivery.js"
import { runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"

const env = process.env

async function mkBehind() {
  const { desk, elsewhere } = await mkShared()
  for (const name of ["changed.md", "edited.md"]) await write(elsewhere, name, "one\n")
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "one"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["pull", "-q", "--ff-only"])
  for (const name of ["changed.md", "edited.md"]) await write(elsewhere, name, "two\n")
  await commit(elsewhere, "changed.md", "two\n", "two")
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-q", "--amend", "--no-edit"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q"])
  return { desk }
}

test("#4384: status names a desk that can't catch up, how far behind it is, since when, and only the files still in the way", async () => {
  const { desk } = await mkBehind()
  for (const name of ["changed.md", "edited.md"]) await write(desk, name, "my draft\n")
  await runPushWorker({ root: desk, env, clock: instantClock, fileProblem: () => assert.fail("no filing") })
  const since = new Date(Date.now() - 3_601_000).toISOString()
  updateSyncStatus(desk, env, current => ({ checkout: { ...current.checkout, since } }))
  const look = async () => (await desk_status({ deskRoot: desk, env })).sync
  const both = await look()
  const named = `Desk ${path.basename(desk)} is 1 commit behind the last fetched origin/main.`
  assert.ok(both.checkout_warning.startsWith(named), both.checkout_warning)
  assert.ok(both.checkout_warning.includes(`since ${since}: changed.md, edited.md.`), both.checkout_warning)
  git(desk, ["checkout", "-q", "--", "changed.md"])
  const one = await look()
  assert.ok(one.checkout_warning.includes(`since ${since}: edited.md.`), one.checkout_warning)
  assert.deepEqual(one.checkout.paths, ["edited.md"])
  assert.equal(one.behind, 1)

  updateSyncStatus(desk, env, { blocked: true, reason: "conflict", paths: ["notes/shared.md"], unpushed: 1, blocked_count_source: git(desk, ["rev-parse", "HEAD"]).trim() })
  const blocked = await look()
  assert.deepEqual([blocked.blocked, blocked.checkout.paths, blocked.behind], [true, ["edited.md"], 1])
})
