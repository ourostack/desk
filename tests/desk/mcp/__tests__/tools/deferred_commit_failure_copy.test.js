// Under deferred publication an isolated checkout commits locally but never pushes, so a commit step that stops there
// reports precisely what it did: `beforePush` saved the commit and held the push, `publication` can't confirm the remote.
// Each message names the saved head or the publication ref and carries Git's own stderr, so neither reads "(undefined)".

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { commitFailure } from "../../../../../plugins/desk/mcp/src/util/route-around.js"
import { withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"

const deferred = { DESK_PUBLICATION: "deferred" }
const base = { root: "/iso", paths: ["card.md"], message: "card" }

test("a deferred commit that saved but did not push names the saved head and the stderr", () => {
  const result = withPublicationMode(deferred, () =>
    commitFailure({ ...base, committed: { beforePush: { head: "abc1234" }, stderr: "fatal: no upstream configured" } }))
  assert.equal(result.status, "failed")
  assert.match(result.reason, /abc1234/)
  assert.match(result.reason, /fatal: no upstream configured/)
  assert.doesNotMatch(result.reason, /undefined/)
  assert.ok(result.route_around, "carries a route")
})

test("a deferred commit that cannot confirm the remote names the publication ref and the stderr", () => {
  const result = withPublicationMode(deferred, () =>
    commitFailure({ ...base, committed: { publication: "refs/heads/feature-card", stderr: "error: remote hung up" } }))
  assert.equal(result.status, "unknown")
  assert.match(result.reason, /refs\/heads\/feature-card/)
  assert.match(result.reason, /error: remote hung up/)
  assert.doesNotMatch(result.reason, /undefined/)
  assert.ok(result.route_around, "carries a route")
})
