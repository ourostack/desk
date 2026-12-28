import assert from "node:assert/strict"
import { test } from "node:test"
import { repeatWaitMs } from "../../../../blackbox/lib/repeat-wait.mjs"

const recall = "desk_recall.by_meaning"
const claude = { host: "claude" }

test("a black-box check waits its full time until the same host has failed it, then 30 seconds", () => {
  assert.equal(repeatWaitMs([], claude, recall, 180_000), 180_000)
  const others = [{ host: "claude", id: recall, ok: true }, { host: "claude", id: "desk_status.ready", ok: false }, { host: "copilot", id: recall, ok: false }]
  assert.equal(repeatWaitMs(others, claude, recall, 180_000), 180_000)
  const failed = [{ host: "claude", id: recall, ok: false }]
  assert.equal(repeatWaitMs(failed, claude, recall, 180_000), 30_000)
  assert.equal(repeatWaitMs(failed, claude, recall, 5_000), 5_000)
})
