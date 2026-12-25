import { test } from "node:test"
import assert from "node:assert/strict"
import { statusObservedSince } from "./_status_observation.js"

test("consumer qualification rejects old-root, old-time, undated and silently relabeled cached detail", () => {
  const recent = {
    root: { path: "root" }, search: { state: "ready" }, write_scope: { mode: "workspace" },
    status_detail: "cached: completed same-context computation", status_detail_from: "2026-10-10T01:00:00.000Z",
  }
  const checkpoint = { root: "root", since: Date.parse("2026-10-10T00:59:59.999Z") }
  assert.equal(statusObservedSince(recent, checkpoint), true)
  assert.equal(statusObservedSince(recent, { ...checkpoint, since: checkpoint.since + 2 }), false)
  assert.equal(statusObservedSince(recent, { ...checkpoint, root: "old-root" }), false)
  assert.equal(statusObservedSince({ ...recent, status_detail_from: undefined }, checkpoint), false)
  assert.throws(() => statusObservedSince({ ...recent, status_detail: "fresh" }, checkpoint), /cached/u)
  assert.throws(() => statusObservedSince({ ...recent, status_detail: undefined }, checkpoint))
})
