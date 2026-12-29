// A server stalled in startup, recovered by the command its own refusal gives (#4199). It drives the real bootstrap.cjs, idle proxy and server over stdio. The stall is made by the preload: it shows the recovery, not what stalled the reported Mac.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import * as path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { git, makeGitDesk, startDesk } from "../runtime/_admission_fixtures.js"

const preload = fileURLToPath(new URL("./stalled_start_preload.cjs", import.meta.url))

test("running the command a stalled server gives, then resending the refused call, saves the entry once on the same connection (#4199)", async (t) => {
  const fixture = await makeGitDesk("desk-stalled-start-")
  git(fixture.desk, "config", "user.name", "Desk Test")
  git(fixture.desk, "config", "user.email", "desk-test@example.invalid")
  const held = path.join(fixture.root, "held")
  const session = await startDesk(fixture, {
    entry: "bootstrap",
    args: ["--root", fixture.desk],
    env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, DESK_TEST_STALLED_START: held },
  })
  t.after(() => session.close())
  const call = { track: "ops", slug: "harbor-lights", log: "Ferry departed late" }

  const refused = await session.call("task_update", call)
  assert.equal(refused.isError, true, JSON.stringify(refused.payload))
  assert.equal(refused.payload.phase, "resolving_inputs")
  const { fix } = refused.payload
  assert.equal((await session.call("desk_status")).payload.fix, fix.replace(" task_update was not dispatched or saved.", ""))
  const command = /run `([^`]+)` in your shell/u.exec(fix)?.[1]
  assert.ok(command?.includes(readFileSync(held, "utf8")), fix)

  const ran = spawnSync(command, { shell: true, encoding: "utf8", env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` } })
  assert.equal(ran.status, 0, ran.stderr)
  // The server can still be leaving when the call arrives. That reply says to send it again.
  const saved = await session.call("task_update", call).catch((error) => {
    assert.match(error.message, /The Desk server (?:ended on|exited with).*retry this call/u)
    return session.call("task_update", call)
  })
  assert.equal(saved.payload.status, "logged", JSON.stringify(saved.payload))

  assert.equal(readFileSync(path.join(fixture.desk, "ops/harbor-lights/log.md"), "utf8").split(call.log).length - 1, 1)
  assert.equal(readFileSync(`${held}.servers`, "utf8").trim().split("\n").length, 2)
})
