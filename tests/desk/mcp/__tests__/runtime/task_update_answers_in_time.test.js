// #4405: task_update ran 600 seconds without an answer. These hold one step at a time, under the real session, server and tool, to find which can hold the call, and check what it answers then. A server still starting is in launch/idle_proxy.test.js.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"
import { createDeskSession } from "../../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import { createSaveReceipt } from "../../../../../plugins/desk/mcp/src/runtime/save-receipt.js"
import { oneLine } from "../../../../../plugins/desk/mcp/src/tools/task-body.js"
import { findCard } from "../../../../../plugins/desk/mcp/src/tools/task-card-file.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempRoot } from "../_temp_roots.js"
import { makeGitDesk, git } from "./_admission_fixtures.js"

const BUDGET_MS = 1500
const TRACK = "work"
const SLUG = "slow"
const payload = (result) => JSON.parse(result.content[0].text)
const policy = { lexical: "required", semantic: "unsupported", write_authority: "workspace", authority_provider: null, root: "workspace" }
const fakeEngine = () => ({ warm() {}, noteChange() {}, searchStatus: () => ({ state: "ready", message: "Search is ready." }), async close() {} })

function gate() {
  let open
  const promise = new Promise((resolve) => { open = resolve })
  return { promise, open }
}

async function makeDesk() {
  const base = await mkTempRoot("desk-answers-")
  const root = path.join(base, "desk")
  mkdirSync(root, { recursive: true })
  return { root, state: path.join(base, "state"), readiness: path.join(base, "readiness") }
}

function makeSession(t, desk, { resolveInputs } = {}) {
  const session = createDeskSession({
    args: { person: null },
    deskStateDir: desk.state,
    readinessStateHome: desk.readiness,
    answerBudgetMs: BUDGET_MS,
    stderr: { write: () => {} },
    resolveInputs: resolveInputs ?? (async () => ({ root: { root: desk.root, source: "explicit-root" }, activation: { activationStatus: null, readinessPolicy: policy, stateBranch: null } })),
    loadRuntime: async () => ({ runtimeServer: { callTool: server.callTool, createSearchEngine: fakeEngine }, runtimeStatus: { state: "ready" } }),
    setupDiagnostic: () => ({ status: "setup_required", mode: "setup", summary: "no desk", remediation: [], paths_tried: [] }),
  })
  t.after(async () => { await session.dispose() })
  return session
}

async function call(session, name, input) {
  const keepAlive = setInterval(() => {}, BUDGET_MS)
  try {
    const result = await session.callTool({ name, input: { track: TRACK, slug: SLUG, ...input } })
    return { ...payload(result), isError: result.isError === true }
  } finally {
    clearInterval(keepAlive)
  }
}

const taskDir = (desk) => path.join(desk.root, TRACK, SLUG)
const card = (desk) => readFileSync(path.join(taskDir(desk), "task.md"), "utf8")
const entries = (desk, text) => readFileSync(path.join(taskDir(desk), "log.md"), "utf8").split(text).length - 1
const bullets = (desk, text) => card(desk).split(text).length - 1

async function seeded(t) {
  const desk = await makeDesk()
  const session = makeSession(t, desk)
  await session.callTool({ name: "track_create", input: { slug: TRACK, title: "Work", scope: "test work" } })
  const made = await session.callTool({ name: "task_create", input: { track: TRACK, slug: SLUG, title: "Slow", repos: [] } })
  assert.notEqual(made.isError, true, made.content[0].text)
  return { desk, session }
}

// Replaces one tool for a test, so a step inside it can be held.
function replaceTool(t, name, impl) {
  const original = server.TOOL_IMPLS[name]
  server.TOOL_IMPLS[name] = impl(original)
  t.after(() => { server.TOOL_IMPLS[name] = original })
}

// A finished task brought back with `return_reason` waits for the factory sync after the card is written.
async function holdAfterTheCard(t, session) {
  const finished = await call(session, "task_update", { status: "done" })
  assert.equal(finished.status, "updated", JSON.stringify(finished))
  const held = gate()
  replaceTool(t, "task_update", (original) => (args) => original({ ...args, finalize: () => held.promise }))
  return held
}

const RETURN = { status: "processing", return_reason: "the fix did not hold", note: "came back today", log: "Ruling: reopen it.", body_append: "Appended once." }

test("a startup check that never ends: task_update answers that nothing was written", async (t) => {
  const { desk } = await seeded(t)
  const session = makeSession(t, desk, { resolveInputs: () => new Promise(() => {}) })
  // Disposing would wait for the check that never ends.
  session.dispose = async () => {}
  const answer = await call(session, "task_update", { log: "never written" })
  assert.equal(answer.status, "not_saved", JSON.stringify(answer))
  assert.equal(answer.isError, true)
  assert.match(answer.waiting_on, /startup check/u)
  assert.match(answer.summary, /nothing was written/u)
})

test("an earlier write that does not end holds task_update; it answers, and never writes later", async (t) => {
  const { desk, session } = await seeded(t)
  const held = gate()
  replaceTool(t, "note", () => () => held.promise.then(() => ({ status: "ok" })))
  const earlier = session.callTool({ name: "note", input: {} })
  const before = card(desk)
  const answer = await call(session, "task_update", { log: "queued entry", note: "queued note" })
  assert.equal(answer.status, "not_saved", JSON.stringify(answer))
  assert.match(answer.waiting_on, /an earlier Desk write/u)
  held.open()
  await earlier
  // Anything still queued runs before this call.
  const again = await call(session, "task_update", { log: "queued entry" })
  assert.equal(again.status, "logged", JSON.stringify(again))
  assert.equal(again.already_saved, undefined)
  assert.equal(entries(desk, "queued entry"), 1)
  assert.equal(card(desk), before)
})

test("a move still waiting when the answer goes out does not happen later", async (t) => {
  const { desk, session } = await seeded(t)
  const held = gate()
  replaceTool(t, "note", () => () => held.promise.then(() => ({ status: "ok" })))
  const earlier = session.callTool({ name: "note", input: {} })
  const answer = await call(session, "task_update", { to_slug: "renamed" })
  assert.equal(answer.status, "not_saved", JSON.stringify(answer))
  held.open()
  await earlier
  await call(session, "task_update", { note: "still here" })
  assert.equal(bullets(desk, "still here"), 1)
})

test("resending a call after its move landed leaves the log entry and move alone", async (t) => {
  const { desk, session } = await seeded(t)
  const stateDir = path.join(desk.state, "late-saves")
  const first = await call(session, "task_update", { to_slug: "renamed", log: "move then hold" })
  assert.equal(first.status, "updated", JSON.stringify(first))
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(path.join(stateDir, "move-resend.json"), JSON.stringify({
    at: Date.now(), copies: 0, count: 0, field: "log", text: "move then hold",
    deskRoot: desk.root, person: null, owner: null,
  }))
  const again = await call(session, "task_update", {
    track: TRACK,
    slug: "renamed",
    log: "move then hold",
  })
  assert.equal(again.status, "already_saved", JSON.stringify(again))
  assert.deepEqual(again.already_saved, ["log"], JSON.stringify(again))
  assert.equal(readFileSync(path.join(desk.root, TRACK, "renamed", "log.md"), "utf8").split("move then hold").length - 1, 1)
  assert.match(readFileSync(path.join(desk.root, TRACK, "renamed", "task.md"), "utf8"), /title: Slow/u)
})

test("a slow step after the card: the answer says what was saved, and sending it again adds nothing twice", async (t) => {
  const { desk, session } = await seeded(t)
  const held = await holdAfterTheCard(t, session)
  const answer = await call(session, "task_update", RETURN)
  assert.equal(answer.status, "saving", JSON.stringify(answer))
  assert.equal(answer.isError, false)
  assert.deepEqual(answer.saved, { card: true, log: true })
  assert.match(answer.waiting_on, /factory sync/u)
  held.open()
  const again = await call(session, "task_update", RETURN)
  assert.deepEqual(again.already_saved, ["log", "note", "body_append"], JSON.stringify(again))
  assert.equal(entries(desk, "Ruling: reopen it."), 1)
  assert.equal(bullets(desk, "came back today"), 1)
  assert.equal(bullets(desk, "Appended once."), 1)
})

test("a server started afresh still leaves out what a late call saved", async (t) => {
  const { desk, session } = await seeded(t)
  const held = await holdAfterTheCard(t, session)
  assert.equal((await call(session, "task_update", RETURN)).status, "saving")
  const next = makeSession(t, desk)
  const again = await call(next, "task_update", { log: RETURN.log, note: RETURN.note })
  assert.equal(again.status, "already_saved", JSON.stringify(again))
  assert.deepEqual(again.already_saved, ["log", "note"])
  assert.equal(entries(desk, "Ruling: reopen it."), 1)
  assert.equal(bullets(desk, "came back today"), 1)
  // The caller has now been told, so the same words sent once more are meant.
  held.open()
  const third = await call(next, "task_update", { log: RETURN.log })
  assert.equal(third.already_saved, undefined, JSON.stringify(third))
})

test("after an answer in time, the same log sent twice is two entries and no marker is left", async (t) => {
  const { desk, session } = await seeded(t)
  for (let sent = 0; sent < 2; sent += 1) {
    const answer = await call(session, "task_update", { log: "same words", note: "same note" })
    assert.equal(answer.status, "updated", JSON.stringify(answer))
    assert.equal(answer.already_saved, undefined)
  }
  assert.equal(entries(desk, "same words"), 2)
  assert.deepEqual(readdirSync(path.join(desk.state, "late-saves")), [])
})

test("a marker for text the card never got leaves nothing out", async (t) => {
  const { desk } = await seeded(t)
  const stateDir = path.join(desk.state, "late-saves")
  const args = { deskRoot: desk.root, person: null, input: { track: TRACK, slug: SLUG, note: "not there yet" } }
  const first = createSaveReceipt({ stateDir })
  await first.alreadySaved(args, { findCard, oneLine })
  first.begin("card")
  assert.equal(readdirSync(stateDir).length, 1)
  assert.deepEqual((await createSaveReceipt({ stateDir }).alreadySaved(args, { findCard, oneLine })).saved, [])
})

test("git through task_update's own runner: each command has a time limit, and together the limits stay under 600 seconds", async (t) => {
  const fixture = await makeGitDesk("desk-answers-git-")
  git(fixture.desk, "config", "user.name", "Desk Test")
  git(fixture.desk, "config", "user.email", "desk@example.invalid")
  const limits = []
  const spawnGit = (command, args, options) => {
    limits.push(options?.timeout)
    return spawnSync(command, args, options)
  }
  const result = await task_update({ deskRoot: fixture.desk, input: { track: "ops", slug: "harbor-lights", log: "entry", note: "note" }, spawnGit, schedulePush: () => "deferred" })
  assert.equal(result.status, "updated", JSON.stringify(result))
  assert.ok(limits.length > 0)
  assert.ok(limits.every((limit) => limit > 0), `every git call has a limit: ${limits}`)
  const total = limits.reduce((sum, limit) => sum + limit, 0)
  t.diagnostic(`${limits.length} git calls; their limits add to ${total / 1000} s`)
  assert.ok(total < 600_000)
})
