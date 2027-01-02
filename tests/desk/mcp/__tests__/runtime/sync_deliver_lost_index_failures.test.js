import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { git, write } from "./_sync_delivery.js"
import { lostIndex, noChangeTimes, read, status } from "./_sync_lost_index.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"

const timedOut = () => ({ status: null, signal: "SIGTERM", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" })
for (const [how, answer] of [["fails", () => ({ status: 128, stdout: "", stderr: "fatal: failed" })], ["never answers", timedOut]]) for (const written of [["added.md", "changed.md"], []]) test(`#4384: when any one Git call ${how} while a lost index is recovered (${written.length ? "some" : "none"} of its files written), nothing is lost and the next sync finishes`, { skip: noChangeTimes }, async () => {
  let desk = null
  let before
  const fresh = async () => {
    ({ desk } = await lostIndex({ written, removed: false }))
    await write(desk, "mine.md", "my draft\n")
    await write(desk, "staged.md", "staged on purpose\n")
    git(desk, ["add", "--", "staged.md"])
    before = status(desk)
  }
  const recovered = async at => {
    assert.deepEqual(status(desk), [" M mine.md", "A  staged.md"], at)
    for (const [name, body] of [["changed.md", "changed.md two\n"], ["added.md", "added\n"], ["mine.md", "my draft\n"]]) assert.equal(await read(desk, name), body, at)
    desk = null
  }
  let calls = Infinity
  const wrong = []
  for (let failing = 0; failing <= calls; failing += 1) {
    if (!desk) await fresh()
    let call = 0
    let failed = "none"
    const result = catchUpBehind({ root: desk, spawnGit: (cmd, args, opts) => {
      call += 1
      if (call !== failing) return spawnSync(cmd, args, opts)
      failed = args.slice(2).join(" ")
      return answer()
    } })
    const at = `call ${failing}: ${failed} -> ${JSON.stringify(result)}`
    // The first pass fails nothing and says how many calls there are.
    if (failing === 0) {
      calls = call
      await recovered(at)
      continue
    }
    assert.ok(!existsSync(path.join(desk, ".git/index.lock")), at)
    if (failing < calls && JSON.stringify(status(desk)) === JSON.stringify(before)) {
      if (["current", "caught_up"].includes(result.state)) wrong.push(at)
      continue
    }
    catchUpBehind({ root: desk })
    await recovered(at)
  }
  assert.deepEqual(wrong, [], "a desk still to be recovered never reads as current")
  assert.ok(calls > 20)
})
