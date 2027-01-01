// A server stalled in startup, replaced by the idle proxy once it has answered (#4199). It drives the real bootstrap.cjs, idle proxy and server over stdio. The stall is made by the preload: it shows the recovery, not what stalled the reported Mac.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as path from "node:path"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { waitForProcessesGone } from "../runtime/_controller_exit.js"
import { git, makeGitDesk, startDesk } from "../runtime/_admission_fixtures.js"

// The first call covers the server's launch as well as its 45 s wait, which a loaded runner can stretch past the usual limit.
const SLOW_RUNNER = { timeout: 90_000 }
const preload = fileURLToPath(new URL("./stalled_start_preload.cjs", import.meta.url))

test("a server stuck starting is replaced after it answers, and resending the refused call saves the entry once on the same connection (#4199)", async (t) => {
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

  const refused = await session.call("task_update", call, SLOW_RUNNER)
  assert.equal(refused.isError, true, JSON.stringify(refused.payload))
  assert.equal(refused.payload.phase, "resolving_inputs")
  assert.equal(refused.payload.restarting, true)
  assert.match(refused.payload.fix, /^Send any refused call again now/u)
  const servers = () => readFileSync(`${held}.servers`, "utf8").trim().split("\n").length
  for (const until = Date.now() + 60_000; servers() < 2 && Date.now() < until;) await delay(100)
  assert.equal(servers(), 2, "the new server starts by itself, before anything is sent (#4474)")

  // A cold start on a slow runner can outlast one call's wait. Every call is answered: none is lost with the old server.
  let saved = null
  for (const until = Date.now() + 120_000; saved === null && Date.now() < until;) {
    const reply = await session.call("task_update", call, SLOW_RUNNER)
    if (reply.payload.code !== "admitting" && reply.payload.status !== "saved") saved = reply
  }
  assert.match(String(saved?.payload.status), /^(?:logged|already_saved)$/u, JSON.stringify(saved?.payload))

  assert.equal(readFileSync(path.join(fixture.desk, "ops/harbor-lights/log.md"), "utf8").split(call.log).length - 1, 1)
  assert.equal(servers(), 2)
})

test("a start slower than one call's wait finishes between tries, even when each try comes after the idle time (#4199)", async (t) => {
  const fixture = await makeGitDesk("desk-slow-start-")
  git(fixture.desk, "config", "user.name", "Desk Test")
  git(fixture.desk, "config", "user.email", "desk-test@example.invalid")
  const file = path.join(fixture.root, "slow")
  const session = await startDesk(fixture, {
    entry: "bootstrap",
    args: ["--root", fixture.desk],
    env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, DESK_TEST_STALLED_START: file, DESK_TEST_SLOW_START: "52000", DESK_MCP_IDLE_MS: "3000" },
  })
  t.after(() => session.close())
  const call = { track: "ops", slug: "harbor-lights", log: "Ferry departed late" }

  const refused = await session.call("task_update", call, SLOW_RUNNER)
  assert.equal(refused.payload.code, "admitting", JSON.stringify(refused.payload))
  assert.equal(refused.payload.restarting, false)

  let saved = null
  for (let tries = 0; saved === null && tries < 4; tries += 1) {
    await delay(12_000)
    const reply = await session.call("task_update", call, SLOW_RUNNER)
    if (reply.payload.code !== "admitting" && reply.payload.status !== "saved") saved = reply
  }
  assert.match(String(saved?.payload.status), /^(?:logged|already_saved)$/u, "every try met a server starting from nothing")
  assert.equal(readFileSync(`${file}.servers`, "utf8").trim().split("\n").length, 1)
  assert.equal(readFileSync(path.join(fixture.desk, "ops/harbor-lights/log.md"), "utf8").split(call.log).length - 1, 1)
})

test("with a task in focus, a start slower than the restore goes on in one server and gets the waiting call (#4474)", async (t) => {
  const fixture = await makeGitDesk("desk-slow-focus-")
  git(fixture.desk, "config", "user.name", "Desk Test")
  git(fixture.desk, "config", "user.email", "desk-test@example.invalid")
  const file = path.join(fixture.root, "slow")
  const session = await startDesk(fixture, {
    entry: "bootstrap",
    args: ["--root", fixture.desk],
    env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, DESK_TEST_STALLED_START: file, DESK_TEST_SLOW_START: "20000", DESK_MCP_IDLE_MS: "3000" },
  })
  t.after(() => session.close())
  const servers = () => readFileSync(`${file}.servers`, "utf8").trim().split("\n")
  const untilServed = async (name, input) => {
    for (const until = Date.now() + 120_000; Date.now() < until;) {
      const reply = await session.call(name, input, SLOW_RUNNER)
      // `saved`: the text is in, and the same call sent again brings the save's own answer.
      if (reply.payload.status === "saved") continue
      if (reply.payload.code !== "admitting") return reply
      assert.equal(reply.payload.restarting, false)
    }
    throw new Error(`${name} was never served`)
  }
  const task = { track: "ops", slug: "harbor-lights" }
  const focused = await untilServed("task_focus", task)
  assert.notEqual(focused.isError, true, JSON.stringify(focused.payload))
  const [first] = servers()
  await waitForProcessesGone([Number(first)])

  const call = { ...task, log: "Ferry departed late" }
  const saved = await untilServed("task_update", call)
  assert.match(saved.payload.status, /^(?:logged|already_saved)$/u, JSON.stringify(saved.payload))
  assert.equal(servers().length, 2, "the slow start was not thrown away")
  assert.equal(readFileSync(path.join(fixture.desk, "ops/harbor-lights/log.md"), "utf8").split(call.log).length - 1, 1)
  // No note means the card in focus is the one that was updated.
  if (saved.payload.focus_note !== undefined) assert.match(saved.payload.focus_note, /cannot tell whether a task was in focus/u)
})
