import { test } from "node:test"
import assert from "node:assert/strict"
import nodeFs, { mkdtempSync, promises as fs, readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import * as os from "node:os"
import * as path from "node:path"
import { osEnv } from "../_os_env.js"

import { BURST_LAUNCHES, LAUNCHES_FILE, QUOTA_WAIT_MS, REPEAT_LAUNCHES, finishAgentLaunch, quotaHeldUntil, reserveAgentLaunch } from "../../../../../plugins/desk/mcp/src/factory/launch-guard.js"
import { listStatusAside } from "../../../../../plugins/desk/mcp/src/factory/loop-worker-state.js"
import { factoryStateRoot } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { removeTreeSync } from "../_remove_tree.js"

const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE
const NOW = Date.parse("2026-12-22T12:00:00.000Z")

async function scratch(run) {
  const base = await fs.realpath(mkdtempSync(path.join(os.tmpdir(), "desk-launch-guard-")))
  const env = osEnv({ HOME: base, XDG_STATE_HOME: path.join(base, "state") })
  try {
    const file = path.join(await factoryStateRoot(env), LAUNCHES_FILE)
    return await run(env, file, async () => JSON.parse(await fs.readFile(file, "utf8")))
  } finally {
    removeTreeSync(base)
  }
}
const state = async (env, job, now) => (await reserveAgentLaunch(env, { job, now })).state

test("a hundred launches in a row that bring results are never held", () => scratch(async (env, _file, written) => {
  for (let index = 0; index < 100; index += 1) {
    const { state: answer, token } = await reserveAgentLaunch(env, { job: `job-${index % 5}`, now: NOW + index * 1000 })
    assert.equal(answer, "reserved")
    await finishAgentLaunch(env, { token, accepted: true })
  }
  assert.deepEqual(await written(), [])
}))

test("a burst with nothing to show for it is held, and ends as it ages or as one is accepted", () => scratch(async (env) => {
  let last
  const running = []
  for (let index = 0; index < BURST_LAUNCHES; index += 1) running.push((last = await reserveAgentLaunch(env, { now: NOW + index * 1000 })))
  assert.equal(await state(env, "side by side", NOW + 11 * 1000), "reserved", "launches still running are no burst, however many")
  for (const [index, { token }] of running.entries()) await finishAgentLaunch(env, { token, endedAt: NOW + index * 1000 })
  assert.equal(await state(env, "job", NOW + MINUTE), "launch_burst")
  assert.equal((await reserveAgentLaunch(env, { now: NOW + MINUTE })).token, undefined)
  await finishAgentLaunch(env, { token: last.token, accepted: true })
  const next = await reserveAgentLaunch(env, { job: "job", now: NOW + MINUTE })
  assert.equal(next.state, "reserved", "a run over several jobs that was accepted takes only itself out")
  await finishAgentLaunch(env, { token: next.token, endedAt: NOW + MINUTE })
  assert.equal(await state(env, "job", NOW + MINUTE), "launch_burst")
  assert.equal(await state(env, "job", NOW + 10 * MINUTE), "reserved")
}))

test("a job launched again and again with no result is held for a day, others are not, and a result clears it", () => scratch(async (env) => {
  const tokens = []
  for (let index = 0; index < REPEAT_LAUNCHES; index += 1) tokens.push((await reserveAgentLaunch(env, { job: "a", now: NOW + index * 60 * MINUTE })).token)
  assert.equal(await state(env, "a", NOW + 5 * 60 * MINUTE), "job_repeating")
  assert.equal(await state(env, "b", NOW + 5 * 60 * MINUTE), "reserved")
  await finishAgentLaunch(env, { token: tokens[0] })
  assert.equal(await state(env, "a", NOW + 5 * 60 * MINUTE), "reserved", "one that never started is forgotten")
  assert.equal(await state(env, "a", NOW + 5 * 60 * MINUTE), "job_repeating")
  await finishAgentLaunch(env, { token: tokens[1], accepted: true })
  assert.equal(await state(env, "a", NOW + 5 * 60 * MINUTE), "reserved")
  await finishAgentLaunch(env, { token: tokens[1], accepted: true })
  assert.equal(await state(env, "a", NOW + 2 * DAY), "reserved")
}))

test("a launch that never reached the model counts toward a burst, and not against its job", () => scratch(async (env) => {
  for (let index = 0; index < BURST_LAUNCHES; index += 1) {
    const { state: answer, token } = await reserveAgentLaunch(env, { job: "a", now: NOW })
    assert.equal(answer, "reserved", "its job is never held for these")
    await finishAgentLaunch(env, { token, endedAt: NOW, reached: false })
  }
  assert.equal(await state(env, "a", NOW + MINUTE), "launch_burst")
}))

test("a run that met the usage limit holds every launch for a while, counts as no launch, and says until when", () => scratch(async (env, file, written) => {
  const dir = path.dirname(file)
  assert.equal(quotaHeldUntil(dir, NOW), null, "with no record nothing is held")
  for (let round = 0; round < REPEAT_LAUNCHES + 1; round += 1) {
    const at = NOW + round * QUOTA_WAIT_MS
    const { state: answer, token } = await reserveAgentLaunch(env, { job: "a", now: at })
    assert.equal(answer, "reserved", "the wait is over, and none of these runs counts against the job")
    await finishAgentLaunch(env, { token, quotaAt: at })
    assert.equal(await state(env, "b", at + QUOTA_WAIT_MS - 1), "quota_reached")
    assert.equal(quotaHeldUntil(dir, at + 1), at + QUOTA_WAIT_MS)
    assert.equal(quotaHeldUntil(dir, at + QUOTA_WAIT_MS), null)
  }
  assert.equal(quotaHeldUntil(dir, NOW - 1), null, "a mark dated after the clock holds nothing")
  assert.equal((await written()).every(({ quota }) => quota === true), true)
}))

test("launches made at the same moment are all written down", () => scratch(async (env, _file, written) => {
  await Promise.all(Array.from({ length: 6 }, (_, index) => reserveAgentLaunch(env, { job: `job-${index}`, now: NOW })))
  assert.equal((await written()).length, 6)
}))

test("a launch another writer adds in the middle of this one is kept beside it", (t) => scratch(async (env, file, written) => {
  await reserveAgentLaunch(env, { job: "a", now: NOW })
  const parse = JSON.parse
  let raced = false
  t.mock.method(JSON, "parse", (text, ...rest) => {
    if (!raced && String(text).includes('"job":"a"')) {
      raced = true
      t.mock.method(JSON, "parse", parse)
      writeFileSync(file, JSON.stringify([...parse(readFileSync(file, "utf8")), { id: "z", job: "other", at: NOW }]))
    }
    return parse(text, ...rest)
  })
  await reserveAgentLaunch(env, { job: "b", now: NOW })
  t.mock.restoreAll()
  assert.deepEqual((await written()).map(({ job }) => job).sort(), ["a", "b", "other"])
}))

test("a launch another writer adds right after this one landed does not write this one down twice", (t) => scratch(async (env, file, written) => {
  const { unlinkSync } = nodeFs
  let raced = false
  // The swap's last look at its own waiting change comes right after the change is in place.
  t.mock.method(nodeFs, "unlinkSync", (target) => {
    if (!raced && target.startsWith(file)) {
      raced = true
      writeFileSync(file, JSON.stringify([...JSON.parse(readFileSync(file, "utf8")), { id: "z", job: "other", at: NOW }]))
    }
    return unlinkSync(target)
  })
  syncBuiltinESMExports()
  try {
    assert.equal(await state(env, "a", NOW), "reserved")
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.equal(raced, true)
  assert.deepEqual((await written()).map(({ job }) => job), ["a", "other"])
}))

test("a damaged record, and a launch dated after a clock that was set back, hold nothing", () => scratch(async (env, file, written) => {
  await fs.writeFile(file, "{ damaged")
  assert.equal(await state(env, "a", NOW), "reserved")
  await fs.writeFile(file, JSON.stringify([{ id: "x", job: "a", at: "soon" }]))
  for (let index = 0; index < REPEAT_LAUNCHES; index += 1) assert.equal(await state(env, "a", NOW + DAY), "reserved")
  assert.equal(await state(env, "a", NOW), "reserved")
  assert.equal((await written()).length, 1)
}))

test("a folder that cannot be listed has no status files set aside", () => {
  assert.deepEqual(listStatusAside(path.join(os.tmpdir(), "desk-not-here")), [])
})
