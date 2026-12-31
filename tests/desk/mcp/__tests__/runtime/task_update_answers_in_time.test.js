// #4405: task_update ran 600 seconds without an answer. These hold one step at a time, under the real session, server and tool, to find which can hold the call, and check what it answers then. The answer a server is too busy to give itself is in launch/idle_proxy.test.js, and with the real proxy and a slow Git hook in launch/slow_commit_hook.test.js.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"
import { createDeskSession } from "../../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import lateAnswer from "../../../../../plugins/desk/mcp/src/runtime/late-answer.cjs"
import { mkTempRoot } from "../_temp_roots.js"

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

function makeSession(t, desk, { resolveInputs, updates, runtime = {} } = {}) {
  const session = createDeskSession({
    args: { person: null },
    deskStateDir: desk.state,
    readinessStateHome: desk.readiness,
    answerBudgetMs: BUDGET_MS,
    updates,
    stderr: { write: () => {} },
    resolveInputs: resolveInputs ?? (async () => ({ root: { root: desk.root, source: "explicit-root" }, activation: { activationStatus: null, readinessPolicy: policy, stateBranch: null } })),
    loadRuntime: async () => ({ runtimeServer: { callTool: server.callTool, SAVE_RECEIPT: server.SAVE_RECEIPT, createSearchEngine: fakeEngine, ...runtime }, runtimeStatus: { state: "ready" } }),
    setupDiagnostic: () => ({ status: "setup_required", mode: "setup", summary: "no desk", remediation: [], paths_tried: [] }),
  })
  t.after(async () => { await session.dispose() })
  return session
}

async function call(session, name, input, extra = {}) {
  const keepAlive = setInterval(() => {}, BUDGET_MS)
  try {
    const result = await session.callTool({ name, input: { track: TRACK, slug: SLUG, ...input }, ...extra })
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

// Holds the answer after everything is written.
function holdTheAnswer(t) {
  const held = gate()
  replaceTool(t, "task_update", (original) => async (args) => {
    const result = await original(args)
    await held.promise
    return result
  })
  return held
}

const records = (desk) => readdirSync(path.join(desk.state, "late-saves")).sort()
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
  assert.match(answer.summary, /wrote nothing and will not write later/u)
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

test("resending a call after its move landed leaves the log entry and the move alone", async (t) => {
  const { desk, session } = await seeded(t)
  const held = holdTheAnswer(t)
  const move = { to_slug: "renamed", log: "move then hold" }
  const answer = await call(session, "task_update", move)
  assert.equal(answer.status, "saving", JSON.stringify(answer))
  assert.equal(answer.saved.move, true)
  held.open()
  const again = await call(session, "task_update", move)
  assert.equal(again.status, "already_saved", JSON.stringify(again))
  assert.deepEqual(again.already_saved, ["log", "move"])
  assert.equal(again.path, `${TRACK}/renamed/task.md`)
  assert.equal(readFileSync(path.join(desk.root, TRACK, "renamed", "log.md"), "utf8").split("move then hold").length - 1, 1)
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

test("the same call sent through another server while the first still runs adds nothing twice, and a second copy sent on purpose is kept", async (t) => {
  const { desk, session } = await seeded(t)
  const held = await holdAfterTheCard(t, session)
  assert.equal((await call(session, "task_update", RETURN)).status, "saving")
  const next = makeSession(t, desk)
  const again = await call(next, "task_update", { log: RETURN.log, note: RETURN.note })
  assert.equal(again.status, "already_saved", JSON.stringify(again))
  assert.deepEqual(again.already_saved, ["log", "note"])
  assert.match(again.already_saved_problem, /still finishing/u)
  assert.equal(entries(desk, "Ruling: reopen it."), 1)
  assert.equal(bullets(desk, "came back today"), 1)
  held.open()
  const third = await call(next, "task_update", { log: RETURN.log })
  assert.equal(third.already_saved, undefined, JSON.stringify(third))
  assert.equal(entries(desk, "Ruling: reopen it."), 2)
})

test("sent through another server before the first call has written its text, the call waits instead of writing beside it", async (t) => {
  const { desk, session } = await seeded(t)
  const held = gate()
  // The first call has begun, and stops just before its first write.
  replaceTool(t, "task_update", (original) => async (args) => {
    if (args.input.log !== "one entry" || held.used) return original(args)
    held.used = true
    const { saveReceipt } = args
    const place = { deskRoot: args.deskRoot, person: args.person, input: args.input, from: `${TRACK}/${SLUG}`, to: `${TRACK}/${SLUG}`, find: async () => path.join(taskDir(desk), "task.md"), oneLine: (text) => text }
    await saveReceipt.alreadySaved(place)
    saveReceipt.begin("log")
    await held.promise
    const result = await original({ ...args, saveReceipt: undefined })
    saveReceipt.ended()
    return result
  })
  assert.equal((await call(session, "task_update", { log: "one entry" })).status, "saving")
  const next = makeSession(t, desk)
  const waiting = await call(next, "task_update", { log: "one entry" })
  assert.equal(waiting.status, "not_saved", JSON.stringify(waiting))
  assert.match(waiting.waiting_on, /earlier task_update with the same text/u)
  held.open()
  const again = await call(next, "task_update", { log: "one entry" })
  assert.deepEqual(again.already_saved, ["log"], JSON.stringify(again))
  assert.equal(entries(desk, "one entry"), 1)
})

test("only the same text for the same task is left out", async (t) => {
  const { desk, session } = await seeded(t)
  await session.callTool({ name: "task_create", input: { track: TRACK, slug: "other", title: "Other", repos: [] } })
  const held = holdTheAnswer(t)
  assert.equal((await call(session, "task_update", { log: "shared words", body_append: "Ship it." })).status, "saving")
  held.open()
  const elsewhere = await call(session, "task_update", { slug: "other", log: "shared words" })
  assert.equal(elsewhere.already_saved, undefined, JSON.stringify(elsewhere))
  const longer = await call(session, "task_update", { log: "shared words, and more" })
  assert.equal(longer.already_saved, undefined, JSON.stringify(longer))
  const again = await call(session, "task_update", { log: "shared words", body_append: "Ship it.", note: "new words" })
  assert.equal(again.status, "updated", JSON.stringify(again))
  assert.deepEqual(again.already_saved, ["log", "body_append"])
  assert.equal(bullets(desk, "new words"), 1)
  assert.equal(bullets(desk, "Ship it."), 1)
})

test("a call that began but never wrote its text is not counted as saved", async (t) => {
  const { desk, session } = await seeded(t)
  const text = "part of a longer line"
  await call(session, "task_update", { body_append: `This is ${text} already.` })
  const dir = path.join(desk.state, "late-saves")
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "gone.json"), JSON.stringify({
    v: 1, at: Date.now(), pid: 2 ** 30, ended: false, deskRoot: desk.root, person: "null", places: [`${TRACK}/${SLUG}`], fields: [{ field: "body_append", text, owner: null, copies: 0 }],
  }))
  const answer = await call(session, "task_update", { body_append: text })
  assert.equal(answer.already_saved, undefined, JSON.stringify(answer))
  assert.equal(card(desk).split("\n").filter((line) => line === text).length, 1)
})

test("after an answer in time, the same log sent twice is two entries and no record is left", async (t) => {
  const { desk, session } = await seeded(t)
  for (let sent = 0; sent < 2; sent += 1) {
    const answer = await call(session, "task_update", { log: "same words", note: "same note" })
    assert.equal(answer.status, "updated", JSON.stringify(answer))
    assert.equal(answer.already_saved, undefined)
  }
  assert.equal(entries(desk, "same words"), 2)
  assert.deepEqual(records(desk), [])
})

test("a call cancelled after it began counts as unread, so sending it again adds nothing twice", async (t) => {
  const { desk, session } = await seeded(t)
  const held = holdTheAnswer(t)
  const cancel = new AbortController()
  const first = call(session, "task_update", { log: "cancelled words" }, { signal: cancel.signal }).catch(() => {})
  while (!readdirSync(taskDir(desk)).includes("log.md")) await new Promise((resolve) => setTimeout(resolve, 10))
  cancel.abort()
  held.open()
  await first
  const again = await call(session, "task_update", { log: "cancelled words" })
  assert.deepEqual(again.already_saved, ["log"], JSON.stringify(again))
  assert.equal(entries(desk, "cancelled words"), 1)
})

test("behind the idle proxy: a call the proxy has stopped never writes, and only an answer the proxy passed on clears the record", async (t) => {
  const desk = (await seeded(t)).desk
  const dir = path.join(desk.state, "late-saves")
  const told = []
  const session = makeSession(t, desk, { updates: { keyFor: (id) => `call-${id}`, report: (key, progress) => told.push([key, progress.waiting_on, progress.saved]) } })
  mkdirSync(dir, { recursive: true })
  assert.equal(lateAnswer.claim(dir, "call-1", { v: 1, at: Date.now(), stopped: true }), true)
  const stopped = await session.callTool({ name: "task_update", input: { track: TRACK, slug: SLUG, log: "stopped words" }, callId: 1 })
  assert.equal(stopped.isError, true)
  assert.equal(readdirSync(taskDir(desk)).includes("log.md"), false)
  session.updateAnswered("call-1", false)

  assert.equal((await call(session, "task_update", { log: "proxied words" }, { callId: 2 })).status, "logged")
  assert.ok(records(desk).includes("call-2.json"), "kept until the proxy says the answer was passed on")
  assert.deepEqual(told.filter(([key]) => key === "call-2").at(-1)[2], { log: true })
  session.updateAnswered("call-2", false)
  const again = await call(session, "task_update", { log: "proxied words" }, { callId: 3 })
  assert.deepEqual(again.already_saved, ["log"], JSON.stringify(again))
  session.updateAnswered("call-3", true)
  assert.equal((await call(session, "task_update", { log: "proxied words" }, { callId: 4 })).status, "logged")
  session.updateAnswered("call-4", true)
  session.updateAnswered("unknown", true)
  assert.equal(entries(desk, "proxied words"), 2)
  assert.equal(records(desk).includes("call-4.json"), false)
})

test("a release that does not say when it begins to write is never reported as not saved", async (t) => {
  const { desk } = await seeded(t)
  const session = makeSession(t, desk, { runtime: { SAVE_RECEIPT: undefined, callTool: () => new Promise(() => {}) } })
  // Disposing would wait for the call that never ends.
  session.dispose = async () => {}
  const answer = await call(session, "task_update", { log: "unknown words" })
  assert.equal(answer.status, "saving", JSON.stringify(answer))
  assert.equal(answer.saved, undefined)
  assert.match(answer.summary, /can't tell yet what was written/u)
})
