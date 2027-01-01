// A focus declared with task_focus survives the idle proxy ending and restarting the real server child.
//
// This drives the real bootstrap.cjs (its idle proxy and its index.js child) over stdio against a synthetic git desk. It proves the mechanism with a short idle time, not the original #1811 incident or any live host.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"
import { git, makeGitDesk, startDesk, settled } from "../runtime/_admission_fixtures.js"
import { bootstrapPath, isolatedEnv } from "./_mcp_handshake.js"
import { openSession } from "./_mcp_session.js"

const preload = fileURLToPath(new URL("./focus_continuity_preload.cjs", import.meta.url))
const NO_FOCUS = "no task in focus"
const IDLE_MS = 1200

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    if (error.code === "EPERM") return true
    throw error
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, what, deadlineMs = 15000, intervalMs = 25) {
  const deadline = Date.now() + deadlineMs
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(intervalMs)
  }
}

async function open(extraEnv = {}) {
  const fixture = await makeGitDesk("desk-focus-continuity-")
  const log = path.join(fixture.root, "processes.jsonl")
  writeFileSync(log, "")
  const session = await startDesk(fixture, {
    entry: "bootstrap",
    args: ["--root", fixture.desk],
    env: { DESK_MCP_IDLE_MS: String(IDLE_MS), NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, DESK_TEST_PROCESS_LOG: log, ...extraEnv },
  })
  const processes = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const servers = () => processes().filter((entry) => String(entry.argv1).endsWith("index.js"))
  await session.statusUntil(settled)
  const note = (result) => JSON.stringify(result.payload).includes("focused on") ? "focused" : JSON.stringify(result.payload).includes(NO_FOCUS) ? "none" : "silent"
  return { fixture, session, servers, processes, note }
}

// A call that changes nothing, used to bring the next child up before the probe.
const resume = (session) => session.request("tools/list")

async function idleRestart(h) {
  const before = h.servers()
  const pid = before[before.length - 1].pid
  await waitFor(() => !alive(pid), "the idle child to end")
  await resume(h.session)
  const after = await waitFor(() => (h.servers().length > before.length ? h.servers() : null), "a new child")
  assert.notEqual(after[after.length - 1].pid, pid)
  return after[after.length - 1]
}

const harbor = { track: "ops", slug: "harbor-lights" }
const update = (session, task = harbor) => session.call("task_update", { ...task, status: "paused", pause_reason: { operator_words: "Pause for now." } })

test("task_update wakes the idle child and appends each log entry once without a status call", async (t) => {
  const h = await open()
  t.after(() => h.session.close())
  git(h.fixture.desk, "config", "user.name", "Desk Test")
  git(h.fixture.desk, "config", "user.email", "desk-test@example.invalid")
  const relative = "ops/harbor-lights/log.md"
  const file = path.join(h.fixture.desk, relative)
  const entries = ["Ferry departed", "Ferry arrived"]
  for (const [index, log] of entries.entries()) {
    if (index === 1) assert.equal((await h.session.call("task_focus", harbor)).isError, false)
    const pid = h.servers().at(-1).pid
    await waitFor(() => !alive(pid), "the idle child to end")
    const result = await h.session.call("task_update", { ...harbor, log })
    assert.equal(result.payload.status, "logged", JSON.stringify(result.payload))
    assert.notEqual(h.servers().at(-1).pid, pid)
    const text = readFileSync(file, "utf8")
    for (const entry of entries.slice(0, index + 1)) assert.equal(text.split(entry).length - 1, 1)
  }
  const blob = git(h.fixture.desk, "hash-object", relative)
  await waitFor(() => git(h.fixture.origin, "ls-tree", "main", relative).includes(blob), "the logged bytes on origin/main", 60000, 500)
  assert.equal(git(h.fixture.desk, "rev-parse", `HEAD:${relative}`), blob)
})

// The product files and card bytes, by hash, so a failure names the file and not 30 MB of model weights. The search index's SQLite files and the downloaded embedding model are runtime cache that a server may touch at any time, so they alone are left out.
const RUNTIME_CACHE = [/^\.state\/desk-(?:index-[0-9a-f]+|vectors)\.sqlite(?:-shm|-wal|-journal)?$/u, /^\.state\/embedding-model(?:\/|$)/u]

function snapshotDesk(fixture) {
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue
      const full = path.join(dir, entry.name)
      const relative = path.relative(fixture.desk, full).split(path.sep).join("/")
      if (RUNTIME_CACHE.some((pattern) => pattern.test(relative))) continue
      if (entry.isDirectory()) walk(full)
      else files.push([relative, createHash("sha256").update(readFileSync(full)).digest("hex")])
    }
  }
  walk(fixture.desk)
  files.sort((a, b) => (a[0] < b[0] ? -1 : 1))
  return { files, head: git(fixture.desk, "rev-parse", "HEAD"), porcelain: git(fixture.desk, "status", "--porcelain") }
}

test("a task_focus survives an idle restart: the resume writes nothing and task_update carries no no-focus note", async (t) => {
  const h = await open()
  t.after(() => h.session.close())
  const focused = await h.session.call("task_focus", { action: "focus", ...harbor })
  assert.equal(focused.isError, false, JSON.stringify(focused.payload))
  const first = h.servers()[0]
  const toolsBefore = JSON.stringify((await h.session.request("tools/list")).result)
  // Captured before the lifecycle transition, so the whole resume and restore is bracketed.
  const before = snapshotDesk(h.fixture)
  const second = await idleRestart(h)
  assert.ok(String(second.argv1).endsWith("index.js"))
  // tools/list is answered only after the restore ended; nothing may have been written by then.
  assert.equal(JSON.stringify((await h.session.request("tools/list")).result), toolsBefore)
  assert.deepEqual(snapshotDesk(h.fixture), before)
  const result = await update(h.session)
  assert.equal(result.isError, false, JSON.stringify(result.payload))
  assert.equal(h.note(result), "silent", JSON.stringify(result.payload))
  assert.match(h.session.stderr(), /focus handoff restored/u)
  assert.notEqual(first.pid, second.pid)
})

test("a server too busy to answer until after its input was closed still hands its focus over (#4115)", { skip: process.platform === "win32" && "Windows cannot pause a process with a signal" }, async (t) => {
  const inputLog = path.join(mkdtempSync(path.join(tmpdir(), "desk-input-closed-")), "pids")
  t.after(() => removeTree(path.dirname(inputLog)))
  writeFileSync(inputLog, "")
  const h = await open({ DESK_TEST_INPUT_CLOSED_LOG: inputLog })
  t.after(() => h.session.close())
  assert.equal((await h.session.call("task_focus", { action: "focus", ...harbor })).isError, false)
  const { pid } = h.servers().at(-1)
  // A server still working out the full status it was asked for is kept, and a paused one never finishes it.
  await h.session.statusUntil((status) => status.detail_pending !== true)
  const inputClosed = () => readFileSync(inputLog, "utf8").split("\n").includes(String(pid))
  // Left paused after a failure, it would hold this file open until CI stops the whole shard.
  t.after(() => { if (alive(pid)) process.kill(pid, "SIGKILL") })
  process.kill(pid, "SIGSTOP")
  assert.equal(inputClosed(), false, "the server was paused before the proxy closed its input")
  await waitFor(inputClosed, "the proxy to close the paused server's input")
  process.kill(pid, "SIGCONT")
  await waitFor(() => !alive(pid), "the paused child to end")
  await resume(h.session)
  const result = await update(h.session)
  assert.equal(result.isError, false, JSON.stringify(result.payload))
  assert.equal(h.note(result), "silent", JSON.stringify(result.payload))
  assert.match(h.session.stderr(), /focus handoff restored/u)
})

test("an explicit clear stays a declaration across a restart: no no-focus note and no stale focused-on hint", async (t) => {
  const h = await open()
  t.after(() => h.session.close())
  const focused = await h.session.call("task_focus", harbor)
  assert.equal(focused.isError, false, JSON.stringify(focused.payload))
  const cleared = await h.session.call("task_focus", { clear: true })
  assert.equal(cleared.isError, false, JSON.stringify(cleared.payload))
  assert.equal(cleared.payload.status, "cleared")
  // Create a second card so updating it would produce a "focused on ops/harbor-lights" hint if clear had not taken effect.
  const other = await h.session.call("task_create", { track: "ops", slug: "second-beacon", title: "Second beacon", status: "processing" })
  assert.equal(other.isError, false, JSON.stringify(other.payload))
  await idleRestart(h)
  assert.equal(h.note(await update(h.session, { track: "ops", slug: "second-beacon" })), "silent")
  assert.equal(h.note(await update(h.session, harbor)), "silent")
  assert.match(h.session.stderr(), /focus handoff restored/u)
})

test("task_create({ focus: true }) survives an idle restart without losing focus (#1811)", async (t) => {
  const h = await open()
  t.after(() => h.session.close())
  const created = await h.session.call("task_create", { track: "ops", slug: "fresh-lane", title: "Fresh lane", status: "processing", focus: true })
  assert.equal(created.isError, false, JSON.stringify(created.payload))
  assert.equal(created.payload.focused, true)
  const before = snapshotDesk(h.fixture)
  await idleRestart(h)
  assert.deepEqual(snapshotDesk(h.fixture), before)
  const updated = await update(h.session, { track: "ops", slug: "fresh-lane" })
  assert.equal(updated.isError, false, JSON.stringify(updated.payload))
  assert.equal(h.note(updated), "silent", JSON.stringify(updated.payload))
  assert.match(h.session.stderr(), /focus handoff restored/u)
})

test("a card that moved while the server was idle is reported, not silently dropped", async (t) => {
  const h = await open()
  t.after(() => h.session.close())
  await h.session.call("task_focus", { action: "focus", ...harbor })
  const pid = h.servers()[0].pid
  await waitFor(() => !alive(pid), "the idle child to end")
  renameSync(path.join(h.fixture.desk, "ops", "harbor-lights"), path.join(h.fixture.desk, "ops", "harbor-moved"))
  await resume(h.session)
  await waitFor(() => h.session.stderr().includes("focus handoff card_missing"), "the missing card to be classified", 8000)
  const result = await update(h.session, { track: "ops", slug: "harbor-moved" })
  assert.doesNotMatch(JSON.stringify(result.payload), /focused on ops\/harbor-lights/u)
})

test("with the idle proxy off there is no handoff channel", async (t) => {
  const h = await open({ DESK_MCP_IDLE_MS: "0" })
  t.after(() => h.session.close())
  const log = h.processes().filter((entry) => String(entry.argv1).endsWith("index.js"))
  assert.ok(log.every((entry) => entry.ipc === false))
})

test("selecting a non-current Node still retires idle servers and restarts with focus handoff (#2311)", async (t) => {
  const fixture = await makeGitDesk("desk-noncurrent-idle-")
  const log = path.join(fixture.root, "processes.jsonl")
  writeFileSync(log, "")
  const session = await openSession({
    command: process.execPath,
    args: [
      "-e",
      "require(process.env.DESK_TEST_BOOTSTRAP).run({ current: { path: process.env.DESK_TEST_OLD_NODE, version: 'v16.20.2', abi: '93' }, args: ['--root', process.env.DESK_TEST_DESK] })",
    ],
    cwd: fixture.root,
    env: isolatedEnv(fixture, {
      DESK: undefined,
      ...(process.platform === "win32" ? {} : { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` }),
      DESK_MCP_IDLE_MS: String(IDLE_MS),
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      DESK_TEST_PROCESS_LOG: log,
      DESK_TEST_BOOTSTRAP: bootstrapPath,
      DESK_TEST_OLD_NODE: path.join(fixture.root, "old-host-node"),
      DESK_TEST_DESK: fixture.desk,
    }),
  })
  t.after(() => session.close())
  const servers = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => String(entry.argv1).endsWith("index.js"))
  await session.statusUntil(settled)
  const focused = await session.call("task_focus", { action: "focus", ...harbor })
  assert.equal(focused.isError, false, JSON.stringify(focused.payload))
  const first = servers()[0]
  assert.equal(first.ipc, true, "non-current Node selection still starts index.js with the idle proxy IPC channel")
  await waitFor(() => !alive(first.pid), "the non-current idle child to retire")
  await resume(session)
  const after = await waitFor(() => (servers().length > 1 ? servers() : null), "a restarted non-current child")
  assert.notEqual(after.at(-1).pid, first.pid)
  const result = await update(session)
  assert.equal(result.isError, false, JSON.stringify(result.payload))
  assert.doesNotMatch(JSON.stringify(result.payload), new RegExp(NO_FOCUS, "u"))
  assert.match(session.stderr(), /focus handoff restored/u)
})

