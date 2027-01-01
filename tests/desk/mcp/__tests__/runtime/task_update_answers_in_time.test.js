// #4405: task_update ran 600 seconds without an answer. These hold one step at a time, under the real session, server and tool, to find which can hold the call, and check what it answers then. The answer a server is too busy to give itself is in launch/idle_proxy.test.js, and with the real proxy and a slow Git hook in launch/slow_commit_hook.test.js.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"
import { createDeskSession } from "../../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import lateAnswer from "../../../../../plugins/desk/mcp/src/runtime/late-answer.cjs"
import { folderHandle } from "../../../../../plugins/desk/mcp/src/desk/handles.js"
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

const REAL = { ...server.TOOL_IMPLS }
// Replaces one tool for a test, so a step inside it can be held.
function replaceTool(t, name, impl) {
  server.TOOL_IMPLS[name] = impl(server.TOOL_IMPLS[name])
  t.after(() => { server.TOOL_IMPLS[name] = REAL[name] })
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
const saves = (desk) => records(desk).filter((name) => name.startsWith("save-"))
// Leaves the one save as a server that died would have.
function killed(desk, change = {}) {
  const [name] = saves(desk)
  const file = path.join(desk.state, "late-saves", name)
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), pid: 2 ** 30, owner: "gone", ...change }))
}
const until = async (ready) => { while (!ready()) await new Promise((resolve) => setTimeout(resolve, 10)) }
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
  const next = await call(session, "task_update", { note: "still here" })
  assert.equal(next.status, "updated", JSON.stringify(next))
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
  assert.equal(again.to, `${TRACK}/renamed`)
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
  assert.equal(again.status, "already_saved", JSON.stringify(again))
  assert.match(again.already_saved_note, /already saved this same call/u)
  assert.equal(entries(desk, "Ruling: reopen it."), 1)
  assert.equal(bullets(desk, "came back today"), 1)
  assert.equal(bullets(desk, "Appended once."), 1)
})

test("the same call sent through another server waits for the first and returns its answer, and a second copy sent on purpose is kept", async (t) => {
  const { desk, session } = await seeded(t)
  const held = await holdAfterTheCard(t, session)
  assert.equal((await call(session, "task_update", RETURN)).status, "saving")
  const next = makeSession(t, desk)
  const waiting = await call(next, "task_update", RETURN)
  assert.equal(waiting.status, "not_saved", JSON.stringify(waiting))
  assert.match(waiting.waiting_on, /the same call sent earlier to finish/u)
  held.open()
  const again = await call(next, "task_update", RETURN)
  assert.equal(again.status, "already_saved", JSON.stringify(again))
  assert.equal(entries(desk, RETURN.log), 1)
  assert.equal(bullets(desk, RETURN.note), 1)
  const third = await call(next, "task_update", RETURN)
  assert.equal(third.status, "updated", JSON.stringify(third))
  assert.equal(entries(desk, RETURN.log), 2)
})

test("sent through another server before the first call has written its text, the call waits instead of writing beside it", async (t) => {
  const { desk, session } = await seeded(t)
  const held = gate()
  // The first call has begun, and stops just before its first write.
  replaceTool(t, "task_update", (original) => async (args) => {
    if (held.used) return original(args)
    held.used = true
    args.saveReceipt.begin({ part: "log", file: path.join(taskDir(desk), "log.md"), id: "never written" })
    await held.promise
    args.saveReceipt.ended({ problem: "stopped before writing" })
    throw new Error("stopped before writing")
  })
  assert.equal((await call(session, "task_update", { log: "one entry" })).status, "saving")
  const next = makeSession(t, desk)
  const waiting = await call(next, "task_update", { log: "one entry" })
  assert.equal(waiting.status, "not_saved", JSON.stringify(waiting))
  assert.match(waiting.waiting_on, /the same call sent earlier to finish/u)
  held.open()
  const again = await call(next, "task_update", { log: "one entry" })
  assert.equal(again.status, "logged", JSON.stringify(again))
  assert.equal(entries(desk, "one entry"), 1)
})

test("however many resends are answered late, a log, a note and an appended text are each saved once", async (t) => {
  const { desk, session } = await seeded(t)
  const words = { log: "Ruling: once.", note: "noted once", body_append: "Appended once." }
  const late = holdTheAnswer(t)
  assert.equal((await call(session, "task_update", words)).status, "saving")
  late.open()
  // Twice the resend times out behind another write, before its own first one, and that answer is read.
  for (let resend = 0; resend < 2; resend += 1) {
    const behind = gate()
    replaceTool(t, "note", () => () => behind.promise.then(() => ({ status: "ok" })))
    const earlier = session.callTool({ name: "note", input: {} })
    assert.equal((await call(session, "task_update", words)).status, "not_saved")
    behind.open()
    await earlier
    // The place the resend left passes before the next write queues.
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const again = await call(session, "task_update", words)
  assert.equal(again.status, "already_saved", JSON.stringify(again))
  assert.equal(entries(desk, words.log), 1)
  assert.equal(bullets(desk, words.note), 1)
  assert.equal(bullets(desk, words.body_append), 1)
})

test("a call that replaces the section its own text lands in keeps that text when it is sent again", async (t) => {
  for (const input of [
    { replace_section: { heading: "Progress log", markdown: "Rewritten." }, note: "KEEPME" },
    { replace_section: { heading: "Findings", markdown: "Rewritten." }, body_append: "KEEPME" },
  ]) {
    const { desk, session } = await seeded(t)
    await call(session, "task_update", { note: "an old note", body_append: "## Findings\n\nOld text." })
    const late = holdTheAnswer(t)
    const first = await call(session, "task_update", input)
    assert.equal(first.status, "saving", JSON.stringify(first))
    late.open()
    assert.equal((await call(session, "task_update", input)).status, "already_saved")
    assert.equal(bullets(desk, "KEEPME"), 1, card(desk))
    assert.equal(bullets(desk, "Rewritten."), 1, card(desk))
  }
})

test("sending a finished move, rename, merge or unarchive again says it is done and where the card is", async (t) => {
  const cases = [
    ["a rename", { to_slug: "renamed" }, `${TRACK}/renamed`],
    ["a move", { to_track: "other" }, `other/${SLUG}`],
    ["a merge", { into_task: "keeper" }, /^work\/keeper\/_iterations\/.*-slow$/u],
    ["an unarchive", { unarchive: true }, `${TRACK}/${SLUG}`],
  ]
  for (const byHandle of [false, true]) {
    for (const [name, fields, to] of cases) {
      const { desk, session } = await seeded(t)
      await session.callTool({ name: "track_create", input: { slug: "other", title: "Other", scope: "other work" } })
      await session.callTool({ name: "task_create", input: { track: TRACK, slug: "keeper", title: "Keeper", repos: [] } })
      let dir = taskDir(desk)
      if (fields.unarchive) {
        dir = path.join(desk.root, TRACK, "_archive", SLUG)
        mkdirSync(path.dirname(dir), { recursive: true })
        renameSync(taskDir(desk), dir)
      }
      const input = { ...(byHandle ? { handle: folderHandle("task", desk.root, dir) } : { track: TRACK, slug: SLUG }), ...fields }
      const send = async () => {
        const keepAlive = setInterval(() => {}, BUDGET_MS)
        try { return payload(await session.callTool({ name: "task_update", input })) } finally { clearInterval(keepAlive) }
      }
      const late = holdTheAnswer(t)
      const first = await send()
      assert.equal(first.status, "saving", `${name}: ${JSON.stringify(first)}`)
      assert.deepEqual(first.saved, fields.into_task ? { kept_card: true, move: true } : { move: true })
      late.open()
      const again = await send()
      assert.equal(again.status, "already_saved", `${name}: ${JSON.stringify(again)}`)
      if (typeof to === "string") assert.equal(again.to, to)
      else assert.match(again.to, to)
      assert.equal(path.posix.dirname(again.path), again.to)
    }
  }
})

test("sending an update again after its card was archived says where the card is now", async (t) => {
  const { desk, session } = await seeded(t)
  const late = holdTheAnswer(t)
  assert.equal((await call(session, "task_update", { status: "cancelled", note: "set aside for good" })).status, "saving")
  late.open()
  const archived = await call(session, "task_archive", {})
  assert.equal(archived.isError, false, JSON.stringify(archived))
  const again = await call(session, "task_update", { status: "cancelled", note: "set aside for good" })
  assert.deepEqual([again.status, again.path], ["already_saved", `${TRACK}/_archive/${SLUG}/task.md`], JSON.stringify(again))
  assert.equal(readFileSync(path.join(desk.root, again.path), "utf8").split("set aside for good").length - 1, 1)
})

test("only the same call is the same save", async (t) => {
  const { desk, session } = await seeded(t)
  await session.callTool({ name: "task_create", input: { track: TRACK, slug: "other", title: "Other", repos: [] } })
  const held = holdTheAnswer(t)
  assert.equal((await call(session, "task_update", { log: "shared words", body_append: "Ship it." })).status, "saving")
  held.open()
  assert.equal((await call(session, "task_update", { slug: "other", log: "shared words" })).status, "logged")
  assert.equal((await call(session, "task_update", { log: "shared words, and more" })).status, "logged")
  // A new revision guard does not make it another call, since the caller may have read the card in between.
  const again = await call(session, "task_update", { body_append: "Ship it.", log: "shared words", expected_hash: "0".repeat(64) })
  assert.equal(again.status, "already_saved", JSON.stringify(again))
  assert.equal(bullets(desk, "Ship it."), 1)
})

test("after an answer in time, the same log sent twice is two entries and no record is left", async (t) => {
  const { desk, session } = await seeded(t)
  for (let sent = 0; sent < 2; sent += 1) {
    const answer = await call(session, "task_update", { log: "same words", note: "same note" })
    assert.equal(answer.status, "updated", JSON.stringify(answer))
  }
  assert.equal(entries(desk, "same words"), 2)
  assert.deepEqual(records(desk), [])
})

test("a call cancelled after it began counts as unread, so sending it again adds nothing twice", async (t) => {
  const { desk, session } = await seeded(t)
  const held = holdTheAnswer(t)
  const cancel = new AbortController()
  const first = call(session, "task_update", { log: "cancelled words" }, { signal: cancel.signal }).catch(() => {})
  await until(() => readdirSync(taskDir(desk)).includes("log.md"))
  cancel.abort()
  held.open()
  await first
  const again = await call(session, "task_update", { log: "cancelled words" })
  assert.equal(again.status, "already_saved", JSON.stringify(again))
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
  assert.equal(saves(desk).length, 1, "kept until the proxy says the answer was passed on")
  assert.deepEqual(told.filter(([key]) => key === "call-2").at(-1)[2], { log: true })
  session.updateAnswered("call-2", false)
  const again = await call(session, "task_update", { log: "proxied words" }, { callId: 3 })
  assert.equal(again.status, "already_saved", JSON.stringify(again))
  session.updateAnswered("call-3", true)
  assert.equal((await call(session, "task_update", { log: "proxied words" }, { callId: 4 })).status, "logged")
  session.updateAnswered("call-4", true)
  session.updateAnswered("unknown", true)
  assert.equal(entries(desk, "proxied words"), 2)
  assert.deepEqual(saves(desk), [])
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

// A release that appends the log and says nothing about it.
function olderRelease(desk, { hold, fail } = {}) {
  const runtime = { SAVE_RECEIPT: undefined, runs: 0 }
  runtime.callTool = async ({ name, input }) => {
    if (name !== "task_update") return server.callTool({ deskRoot: desk.root, name, input })
    runtime.runs += 1
    writeFileSync(path.join(taskDir(desk), "log.md"), `${input.log}\n`, { flag: "a" })
    await hold?.promise
    if (fail) throw new Error("the older release failed")
    return { content: [{ type: "text", text: JSON.stringify({ status: "logged", path: `${TRACK}/${SLUG}/log.md` }) }] }
  }
  return runtime
}

test("an older release that writes and then hangs is not run again for the same call", async (t) => {
  const { desk } = await seeded(t)
  const hold = gate()
  const runtime = olderRelease(desk, { hold })
  const session = makeSession(t, desk, { runtime })
  assert.equal((await call(session, "task_update", { log: "old words" })).status, "saving")
  const waiting = await call(session, "task_update", { log: "old words" })
  assert.equal(waiting.status, "not_saved", JSON.stringify(waiting))
  hold.open()
  const result = await session.callTool({ name: "task_update", input: { track: TRACK, slug: SLUG, log: "old words" } })
  assert.equal(payload(result).status, "logged")
  assert.match(result.content.at(-1).text, /same call sent earlier\. Desk did not run it twice/u)
  assert.equal(runtime.runs, 1)
  assert.equal(entries(desk, "old words"), 1)
})

test("when the server of an older release is gone, the answer says Desk can't tell, whichever release is asked", async (t) => {
  for (const next of ["older", "this"]) {
    const { desk } = await seeded(t)
    const session = makeSession(t, desk, { runtime: olderRelease(desk, { hold: gate() }) })
    session.dispose = async () => {}
    assert.equal((await call(session, "task_update", { log: "old words" })).status, "saving")
    killed(desk)
    const again = await call(makeSession(t, desk, next === "older" ? { runtime: olderRelease(desk) } : {}), "task_update", { log: "old words" })
    // This release looks for the text itself, so it can say what is there.
    if (next === "this") assert.deepEqual([again.status, again.saved], ["unfinished", { log: true }], JSON.stringify(again))
    else assert.deepEqual([again.status, again.isError], ["unknown", true], JSON.stringify(again))
    assert.match(again.summary, /send only what is missing/u)
    assert.equal(entries(desk, "old words"), 1)
  }
})

test("an older release that fails is not run again, and one asked about this release's finished save returns it", async (t) => {
  const { desk, session } = await seeded(t)
  const failing = makeSession(t, desk, { runtime: olderRelease(desk, { fail: true }) })
  await call(failing, "task_update", { log: "failed words" }).catch(() => {})
  assert.equal((await call(failing, "task_update", { log: "failed words" })).status, "unknown")
  assert.equal(entries(desk, "failed words"), 1)

  const late = holdTheAnswer(t)
  assert.equal((await call(session, "task_update", { log: "new words" })).status, "saving")
  late.open()
  await until(() => saves(desk).some((name) => JSON.parse(readFileSync(path.join(desk.state, "late-saves", name), "utf8")).complete))
  const older = olderRelease(desk)
  assert.equal((await call(makeSession(t, desk, { runtime: older }), "task_update", { log: "new words" })).status, "already_saved")
  assert.equal(older.runs, 0)
  assert.equal(entries(desk, "new words"), 1)
})

const PAGE = { message: "save the page", files: [{ path: `${TRACK}/page.md`, content: "first\n" }] }
const page = (desk) => readFileSync(path.join(desk.root, TRACK, "page.md"), "utf8")
const save = async (session, input = PAGE) => {
  const keepAlive = setInterval(() => {}, BUDGET_MS)
  try {
    const result = await session.callTool({ name: "desk_save", input })
    return { ...payload(result), isError: result.isError === true }
  } finally {
    clearInterval(keepAlive)
  }
}

test("an earlier write that does not end holds desk_save; it answers that nothing was saved, and never writes later", async (t) => {
  const { desk, session } = await seeded(t)
  const held = gate()
  replaceTool(t, "note", () => () => held.promise.then(() => ({ status: "ok" })))
  const earlier = session.callTool({ name: "note", input: {} })
  const answer = await save(session)
  assert.equal(answer.status, "not_saved", JSON.stringify(answer))
  assert.equal(answer.tool, "desk_save")
  assert.match(answer.waiting_on, /an earlier Desk write/u)
  held.open()
  await earlier
  await call(session, "task_update", { note: "after it" })
  assert.throws(() => page(desk), { code: "ENOENT" })
})

test("a desk_save held while it commits says so, and the same call sent again waits for it and then runs", async (t) => {
  const { desk, session } = await seeded(t)
  const held = gate()
  let runs = 0
  replaceTool(t, "desk_save", (original) => async (args) => {
    const result = await original(args)
    runs += 1
    if (runs === 1) await held.promise
    return result
  })
  const answer = await save(session)
  assert.equal(answer.status, "saving", JSON.stringify(answer))
  assert.equal(answer.isError, false)
  assert.match(answer.summary, /^desk_save: Send exactly this call again/u)
  assert.equal(page(desk), "first\n")
  const waiting = await save(session)
  assert.equal(waiting.status, "not_saved", JSON.stringify(waiting))
  held.open()
  await save(session)
  assert.equal(runs, 2)
  assert.equal(page(desk), "first\n")
})

const sha = (content) => createHash("sha256").update(content).digest("hex")

test("a desk_save with an expected revision sent again after it landed is not refused over its own text", async (t) => {
  const { desk, session } = await seeded(t)
  const file = path.join(desk.root, TRACK, "page.md")
  for (const form of ["hash", "mtime"]) {
    for (const where of ["entry", "top"]) {
      writeFileSync(file, "first\n")
      const guard = form === "hash" ? { expected_hash: sha("first\n") } : { expected_mtime: statSync(file).mtimeMs }
      const input = (content) => ({ message: "save", files: [{ path: `${TRACK}/page.md`, content, ...(where === "entry" ? guard : {}) }], ...(where === "top" ? guard : {}) })
      for (let i = 0; i < 2; i += 1) {
        const answer = await save(session, input("second\n"))
        assert.notEqual(answer.isError, true, `${form} ${where}: ${JSON.stringify(answer)}`)
      }
      assert.equal((await save(session, input("third\n"))).isError, true, `${form} ${where}`)
      assert.equal(page(desk), "second\n")
    }
  }
})

test("a desk_save sent again after a late answer never replaces text somebody wrote since", async (t) => {
  for (const replaced of [false, true]) {
    const { desk, session } = await seeded(t)
    const held = gate()
    replaceTool(t, "desk_save", () => async (args) => {
      const result = await REAL.desk_save(args)
      await held.promise
      return result
    })
    assert.equal((await save(session)).status, "saving")
    writeFileSync(path.join(desk.root, TRACK, "page.md"), "somebody newer\n")
    held.open()
    const next = replaced ? makeSession(t, desk) : session
    for (let i = 0; i < 2; i += 1) {
      const again = await save(next)
      assert.equal(again.isError, true, JSON.stringify(again))
      assert.match(JSON.stringify(again), /work\/page\.md/u)
      assert.equal(page(desk), "somebody newer\n")
    }
    const merged = await save(next, { ...PAGE, expected_hash: sha("somebody newer\n") })
    assert.notEqual(merged.isError, true, JSON.stringify(merged))
    assert.equal(page(desk), "first\n")
  }
})

test("a call that ran out of time in the queue gets its place back when it is sent again", async (t) => {
  const { desk, session } = await seeded(t)
  const first = gate()
  const second = gate()
  let notes = 0
  replaceTool(t, "note", () => () => [first, second][notes++].promise.then(() => ({ status: "ok" })))
  const ahead = session.callTool({ name: "note", input: {} })
  const input = { log: "kept its place" }
  assert.equal((await call(session, "task_update", input)).status, "not_saved")
  // This write came later, so the call sent again goes before it.
  const behind = session.callTool({ name: "note", input: {} })
  const again = call(session, "task_update", input)
  await new Promise((resolve) => setTimeout(resolve, 200))
  first.open()
  assert.equal((await again).status, "logged")
  second.open()
  await Promise.all([ahead, behind])
  assert.equal(entries(desk, input.log), 1)
})

test("a place nobody comes back for holds nobody up", async (t) => {
  const { desk, session } = await seeded(t)
  const held = gate()
  replaceTool(t, "note", () => () => held.promise.then(() => ({ status: "ok" })))
  const ahead = session.callTool({ name: "note", input: {} })
  assert.equal((await call(session, "task_update", { log: "given up" })).status, "not_saved")
  held.open()
  await ahead
  const next = await call(session, "task_update", { log: "the next one" })
  assert.equal(next.status, "logged", JSON.stringify(next))
  assert.equal(entries(desk, "given up"), 0)
})

const FOLD = { slug: "asked-again", into_task: SLUG, log: "Folded on purpose." }
async function folding(t) {
  const made = await seeded(t)
  await made.session.callTool({ name: "task_create", input: { track: TRACK, slug: FOLD.slug, title: "Asked again", repos: [] } })
  return made
}

test("a fold whose answer came late carries the folded card's work once", async (t) => {
  const { desk, session } = await folding(t)
  const held = holdTheAnswer(t)
  const answer = await call(session, "task_update", FOLD)
  assert.equal(answer.status, "saving", JSON.stringify(answer))
  assert.deepEqual(answer.saved, { kept_card: true, log: true, move: true })
  held.open()
  const again = await call(session, "task_update", FOLD)
  assert.equal(again.status, "already_saved", JSON.stringify(again))
  assert.equal(entries(desk, FOLD.log), 1)
})

test("a fold that stopped after the kept card was written is finished by the same call, which carries the work once", async (t) => {
  const { desk, session } = await folding(t)
  // The folded card's files can't be moved yet, so the call stops between the two writes.
  const blocked = path.join(taskDir(desk), "_iterations")
  writeFileSync(blocked, "in the way\n")
  const first = await call(session, "task_update", FOLD)
  assert.equal(first.isError, true, JSON.stringify(first))
  const written = entries(desk, FOLD.log)
  rmSync(blocked)
  const again = await call(session, "task_update", FOLD)
  assert.notEqual(again.isError, true, JSON.stringify(again))
  assert.equal(entries(desk, FOLD.log), 1, `after the first call: ${written}`)
  assert.throws(() => readFileSync(path.join(desk.root, TRACK, FOLD.slug, "task.md")), { code: "ENOENT" })
})
