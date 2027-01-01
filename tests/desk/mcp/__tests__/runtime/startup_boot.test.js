// The session boot is Desk's to run, not the agent's: a hook (or the server's first tool reply) starts it, and exactly one place hands the result over.
import "../_isolated_env.mjs"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn as nodeSpawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs, { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { vagueFailuresIn } from "../../../../../plugins/desk/mcp/src/lib/ouro-ui/registry/ouro/ax/precise-copy.ts"
import {
  autoBootEnabled,
  awaitBoot,
  BOOT_WARNING,
  bootAgeSeconds,
  bootContext,
  bootKey,
  bootPaths,
  claimDelivery,
  defaultTaskBoot,
  pendingBootLine,
  promptCanDeliver,
  serverBootKey,
  startBoot,
  WINDOWS_BOOT_LINE,
  wasDelivered,
  withStartupBoot,
} from "../../../../../plugins/desk/mcp/src/runtime/startup-boot.js"
import { runBootCli } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { recordCopilotSession } from "../../../../../plugins/desk/mcp/src/runtime/copilot-session.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import sharedComputer from "../../../../../plugins/desk/hooks/lib/shared-computer.cjs"
import turnEndNote from "../../../../../plugins/desk/hooks/lib/turn-end-note.cjs"
import { bootFixtureEnv } from "../_boot_fixture.js"
import { removeTreeSync } from "../_remove_tree.js"
import { git, mkShared } from "./_sync_delivery.js"

const { SHARED_COMPUTER_RULE } = sharedComputer
const { setNote } = turnEndNote
const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url)).replace(/[\\/]$/u, "")
const ROOT = mkdtempSync(path.join(tmpdir(), "startup-boot-"))
// A boot that is still winding down can hold a folder open on Windows; a leftover temp folder is harmless.
test.after(() => {
  try {
    removeTreeSync(ROOT)
  } catch {
    // Left for the OS to clear.
  }
})
let counter = 0
const fresh = (name) => path.join(ROOT, `${name}-${(counter += 1)}`)
const stateDir = () => fresh("state")
const noWait = async () => {}

// A spawn that starts nothing but records what it was asked, and lets a test write the result the boot would.
function fakeSpawn({ pid = process.pid } = {}) {
  const calls = []
  const spawn = (command, args, options) => {
    calls.push({ command, args, options })
    return { pid, unref() {}, on() {} }
  }
  return { spawn, calls }
}

test("a session's key is its Copilot session id, else its folder, and the server computes the same one", () => {
  assert.equal(bootKey({ sessionId: "abc", folder: "/x" }), "s:abc")
  assert.equal(bootKey({ folder: path.resolve("/x/y") }), `f:${path.resolve("/x/y")}`)
  assert.equal(bootKey({ sessionId: " ", folder: "relative" }), null)
  assert.equal(bootKey({}), null)
  assert.equal(serverBootKey({ COPILOT_AGENT_SESSION_ID: "abc" }), "s:abc")
  assert.equal(serverBootKey({ CLAUDE_PROJECT_DIR: path.resolve("/x/y") }), `f:${path.resolve("/x/y")}`)
  assert.equal(serverBootKey({}), null)
  assert.notEqual(bootPaths({ stateDir: "/s", key: "s:a" }).text, bootPaths({ stateDir: "/s", key: "s:b" }).text)
  assert.match(path.basename(bootPaths({ stateDir: "/s", key: "../../etc" }).text), /^[0-9a-f]{32}\.txt$/u)
})

test("automatic boots stay off when the operator, a headless evaluator or a test run says so", () => {
  assert.equal(autoBootEnabled({}, { allowInTest: true }), true)
  assert.equal(autoBootEnabled({ DESK_AUTO_BOOT: "0" }, { allowInTest: true }), false)
  assert.equal(autoBootEnabled({ DESK_AUTO_BOOT: " 0 " }, { allowInTest: true }), false)
  assert.equal(autoBootEnabled({ DESK_FACTORY_HEADLESS: "1" }, { allowInTest: true }), false)
  assert.equal(autoBootEnabled({ DESK_FACTORY_HEADLESS: "0" }, { allowInTest: true }), true)
  assert.equal(autoBootEnabled({}), false, "this process is a node:test run")
})

test("only a server launched with deferred publication passes that restriction to its startup sync", async () => {
  for (const launch of [undefined, { cwd: ROOT }]) {
    const { spawn, calls } = fakeSpawn()
    const env = { DESK_PUBLICATION: "deferred" }
    startBoot({ key: "s:deferred", stateDir: stateDir(), launch, env, spawn })
    const [{ args, options }] = calls
    let mode
    const code = await runBootCli({ argv: args.slice(1), env: options.env, bootFn: async ({ env }) => {
      mode = env.DESK_PUBLICATION
      return { boot_complete: true, status: "ready", degraded: [], pending: [], instructions: [], root: null, host: null }
    } })
    assert.equal(code, 0)
    assert.equal(mode, launch ? "deferred" : undefined)
    let taskArgs
    await defaultTaskBoot({ env, launch, track: "ops", slug: "draft", script: "other/session-boot.js",
      exec: (_command, args, _options, done) => { taskArgs = args; done(null, "checked") } })
    assert.equal(taskArgs.includes("--publication"), Boolean(launch))
  }
})

test("starting a boot claims it once, runs the plugin's own script in the session folder, and says nothing for a second starter", () => {
  const dir = stateDir()
  const folder = fresh("folder")
  mkdirSync(folder, { recursive: true })
  const { spawn, calls } = fakeSpawn()
  const first = startBoot({ key: "s:one", folder, sessionId: "one", env: { PATH: "x" }, stateDir: dir, spawn })
  assert.equal(first.state, "started")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args[1], "--deliver")
  assert.equal(calls[0].args[2], first.paths.text)
  assert.ok(calls[0].args[0].endsWith(path.join("mcp", "scripts", "session-boot.js")))
  assert.equal(calls[0].options.cwd, folder)
  assert.equal(calls[0].options.detached, true)
  assert.equal(calls[0].options.env.COPILOT_AGENT_SESSION_ID, "one", "the boot binds the desk the server will")
  assert.equal(startBoot({ key: "s:one", folder, sessionId: "one", env: {}, stateDir: dir, spawn }).state, "already")
  assert.equal(calls.length, 1)
  // A resumed session boots afresh.
  writeFileSync(first.paths.text, "old\n")
  assert.equal(claimDelivery(first.paths), true)
  assert.equal(startBoot({ key: "s:one", folder, sessionId: "one", env: {}, stateDir: dir, spawn, fresh: true }).state, "started")
  assert.equal(existsSync(first.paths.text), false)
  assert.equal(wasDelivered(first.paths), false)
  assert.equal(startBoot({ key: null, stateDir: dir, spawn }).state, "failed")
})

test("a boot that cannot be spawned leaves one plain sentence where its result would be", async () => {
  const dir = stateDir()
  const spawn = () => { throw new Error("spawn EAGAIN\nmore") }
  const result = startBoot({ key: "s:fail", folder: undefined, env: {}, stateDir: dir, spawn })
  assert.equal(result.state, "failed")
  const { boot } = await awaitBoot({ paths: result.paths })
  assert.match(boot.text, /^Desk boot: it could not start because Node reported spawn EAGAIN\. Call desk_status for the desk's state\.\n$/u)
})

test("a thrown launch error keeps its code even when the program path breaks the first line", () => {
  const folder = "x".repeat(65)
  const spawn = () => { throw Object.assign(new Error(`spawn /${folder}/EACCES/${folder}\nmore/node EACCES`), { code: "EACCES" }) }
  const result = startBoot({ key: "s:denied", env: {}, stateDir: stateDir(), spawn, hostOptions: { budgetMs: 0 } })
  const saved = readFileSync(result.paths.text, "utf8")
  assert.match(saved, /^Desk boot: it could not start because Node reported EACCES: spawn /u)
  assert.doesNotMatch(saved, /more/u)
})

test("a missing or slow host probe never blocks launch or passes on an unverified PID", () => {
  const env = { DESK_SESSION_HOST_PID: "321", DESK_SESSION_HOST_START: "old" }
  for (const options of [{ platform: "win32" }, { budgetMs: 0 }, { inspect: () => { throw new Error("ps unavailable") } }]) {
    const { spawn, calls } = fakeSpawn()
    let probed = false
    const hostOptions = { parentPid: 102, platform: "linux", inspect: () => { probed = true }, ...options }
    startBoot({ key: "s:unknown", env, stateDir: stateDir(), spawn, hostOptions })
    assert.equal(probed, false)
    assert.equal(calls[0].options.env.DESK_SESSION_HOST_PID, undefined)
    assert.equal(calls[0].options.env.DESK_SESSION_HOST_START, undefined)
  }
  const { spawn, calls } = fakeSpawn()
  startBoot({ key: "s:pid", env, stateDir: stateDir(), spawn, hostOptions: { parentPid: 120, platform: "linux", inspect: () => "120 1 05:00 /bin/copilot" } })
  assert.equal(calls[0].options.env.DESK_SESSION_HOST_PID, undefined, "a PID alone cannot identify a process after detaching")
  assert.equal(calls[0].options.env.DESK_SESSION_HOST_START, undefined)
})

test("waiting for a boot returns its text, says it is still running, or says its process ended without one", async () => {
  const dir = stateDir()
  const { spawn } = fakeSpawn()
  const { paths } = startBoot({ key: "s:wait", env: {}, stateDir: dir, spawn, now: () => 1000 })
  assert.deepEqual(await awaitBoot({ paths, waitMs: 0 }), { boot: null, reason: "running" })
  const clock = { now: 0 }
  const result = await awaitBoot({ paths, waitMs: 120, now: () => clock.now, pause: async (ms) => { clock.now += ms } })
  assert.equal(result.reason, "running", "the wait gives up at its limit")
  writeFileSync(paths.text, "Desk boot: ready\n")
  const ready = await awaitBoot({ paths })
  assert.equal(ready.reason, "ready")
  assert.equal(ready.boot.text, "Desk boot: ready\n")
  assert.equal(typeof ready.boot.seconds, "number")
  // A text that appears while waiting is returned at once.
  rmSync(paths.text)
  let polls = 0
  const late = await awaitBoot({ paths, waitMs: 5000, pause: async () => { if ((polls += 1) === 2) writeFileSync(paths.text, "late\n") } })
  assert.equal(late.boot.text, "late\n")
  assert.deepEqual(await awaitBoot({ paths: bootPaths({ stateDir: dir, key: "s:never" }) }), { boot: null, reason: "none" })
  assert.deepEqual(await awaitBoot({ paths: null }), { boot: null, reason: "none" })
  // A process that has gone and left nothing is reported at once, not after the whole wait.
  const gone = startBoot({ key: "s:gone", env: {}, stateDir: dir, spawn: fakeSpawn({ pid: 2 ** 22 + 12345 }).spawn })
  assert.equal((await awaitBoot({ paths: gone.paths, waitMs: 60_000 })).reason, "ended")
  assert.equal(typeof bootAgeSeconds(paths), "number")
  assert.equal(bootAgeSeconds(bootPaths({ stateDir: dir, key: "s:none" })), undefined)
})

test("exactly one caller may hand the text over", () => {
  const paths = bootPaths({ stateDir: stateDir(), key: "s:once" })
  assert.equal(wasDelivered(paths), false)
  assert.equal(claimDelivery(paths), true)
  assert.equal(claimDelivery(paths), false)
  assert.equal(wasDelivered(paths), true)
  assert.equal(claimDelivery(null), false)
  assert.equal(wasDelivered(undefined), false)
})

test("the context frames the boot as Desk's own and cuts a long one at a line, leaving the rest for the first Desk tool reply", () => {
  const text = `${"line of the boot\n".repeat(100)}`
  const whole = bootContext({ boot: { text, seconds: 2.94 } })
  assert.equal(whole.whole, true)
  assert.match(whole.text, /^Desk boot \(session start, 2\.9 s; not for a child agent with a bounded brief\):\n\nline of the boot\n/u)
  assert.equal(bootContext({ boot: { text: "x\n", seconds: null } }).text.startsWith("Desk boot (session start; "), true)
  const head = bootContext({ boot: { text, seconds: 1 }, maxChars: 600 })
  assert.equal(head.whole, false)
  assert.ok(head.text.length <= 600, String(head.text.length))
  assert.ok(head.text.endsWith("[The rest of the boot arrives with your first Desk tool reply.]"))
  assert.doesNotMatch(head.text, /line of the boo\n\n\[The/u, "cut at a line end")
  assert.match(pendingBootLine({ seconds: 3.14 }), /^Desk's boot is still running \(it started 3\.1 s ago\)\. Call desk_status for its result/u)
  assert.doesNotMatch(pendingBootLine(), /started/u)
  for (const line of [pendingBootLine(), WINDOWS_BOOT_LINE]) assert.match(line, /desk's state.*If you can't find desk_status, it's probably still starting/u)
  assert.doesNotMatch(pendingBootLine(), /node |session-boot/u, "no script to run")
})

const call = (name, input = {}, extra = {}) => ({ name, input, ...extra })
const reply = (text) => ({ content: [{ type: "text", text }] })

test("a start interrupted before recording a PID stops looking live and warns once, without hiding a late result", async () => {
  const dir = stateDir()
  const env = { COPILOT_AGENT_SESSION_ID: "interrupted" }
  const { paths } = startBoot({ key: "s:interrupted", env, stateDir: dir, spawn: fakeSpawn({ pid: null }).spawn })
  const serve = withStartupBoot({ callTool: async () => reply("status"), env, stateDir: dir, allowInTest: true, waitMs: 0 })
  assert.match((await serve(call("desk_status"))).content[1].text, /has not finished/u)
  writeFileSync(paths.start, JSON.stringify({ at: Date.now() - 5000, pid: null }))
  assert.deepEqual(await awaitBoot({ paths }), { boot: null, reason: "ended" })
  const warning = (await serve(call("desk_status"))).content[1].text
  assert.equal(warning, BOOT_WARNING)
  assert.match(warning, /Desk boot: .*out of date.*new session/u)
  assert.doesNotMatch(warning, /stopped|has ended|still running/u)
  assert.deepEqual(await serve(call("desk_status")), reply("status"))
  writeFileSync(paths.text, "Desk boot: recovered\n")
  assert.match((await serve(call("desk_status"))).content[1].text, /Desk boot: recovered/u)
})

test("a prompt needs the original host's start time, even if a new host got the same PID", () => {
  const host = (time) => ({ platform: "linux", parentPid: 101, inspect: () => `101 1 08:25 Wed Dec 23 ${time} 2026 /bin/copilot-runtime --stdio` })
  const original = host("23:00:03")
  const { paths } = startBoot({ key: "s:host", stateDir: stateDir(), env: {}, spawn: fakeSpawn().spawn, hostOptions: original })
  assert.equal(promptCanDeliver(paths, original), true)
  assert.equal(promptCanDeliver(paths, host("23:01:03")), false)
  assert.equal(promptCanDeliver(paths, { budgetMs: 0 }), false)
  writeFileSync(paths.start, JSON.stringify({ pid: process.pid }))
  assert.equal(promptCanDeliver(paths, original), false)
})

test("a result published while the unfinished start is removed still reaches its reader", async () => {
  const paths = bootPaths({ stateDir: stateDir(), key: "s:racing" })
  mkdirSync(path.dirname(paths.start), { recursive: true })
  writeFileSync(paths.start, "")
  let reads = 0
  const result = await awaitBoot({ paths, now: () => {
    if (++reads === 2) {
      writeFileSync(paths.text, "just finished")
      rmSync(paths.start)
    }
    return Date.now()
  } })
  assert.equal(result.boot.text, "just finished")
})

test("a damaged retry selector cannot send an agent the previous attempt's step", () => {
  const options = { key: "s:damaged", stateDir: stateDir(), env: {}, spawn: fakeSpawn().spawn }
  const { paths } = startBoot(options)
  writeFileSync(paths.text, "previous step")
  writeFileSync(`${paths.base}.current`, "../another-attempt")
  assert.throws(() => bootPaths(options), { code: "boot_attempt_invalid" })
  assert.deepEqual(startBoot(options), { state: "failed", paths: null })
})

test("a cancelled reply leaves both the warning and any late result for the next caller", async () => {
  const dir = stateDir()
  const env = { COPILOT_AGENT_SESSION_ID: "cancelled" }
  const { paths } = startBoot({ key: "s:cancelled", env, stateDir: dir, spawn: fakeSpawn({ pid: null }).spawn })
  const controller = new AbortController()
  const serve = withStartupBoot({
    callTool: async () => reply("status"), env, stateDir: dir, allowInTest: true,
    pause: async () => {
      writeFileSync(paths.start, JSON.stringify({ at: Date.now() - 5000, pid: null }))
      controller.abort()
    },
  })
  assert.deepEqual(await serve(call("desk_status", {}, { signal: AbortSignal.abort() })), reply("status"))
  assert.deepEqual(await serve(call("desk_status", {}, { signal: controller.signal })), reply("status"))
  assert.equal(controller.signal.aborted, true)
  assert.match((await serve(call("desk_status"))).content[1].text, /out of date/u)
  writeFileSync(paths.text, "late result")
  assert.match((await serve(call("desk_status"))).content[1].text, /late result/u)
  assert.deepEqual(await serve(call("desk_status")), reply("status"))
})

test("a server warns once even if it cannot save the warning, then delivers the boot after writes recover", async (t) => {
  const { desk, env } = deskFixture("refused-warning")
  env.COPILOT_AGENT_SESSION_ID = "full"
  const dir = resolveDeskStateDir({ env })
  const { paths } = startBoot({ key: "s:full", env, stateDir: dir, spawn: fakeSpawn({ pid: null }).spawn, now: () => Date.now() - 5000 })
  const serve = withStartupBoot({ callTool: async () => reply("status"), env, stateDir: dir, allowInTest: true })
  const refuse = t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (String(file).startsWith(paths.ended)) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })
    return writeFileSync(file, ...args)
  })
  assert.match((await serve(call("desk_status"))).content[1].text, /out of date/u)
  assert.deepEqual(await serve(call("desk_status")), reply("status"))
  refuse.mock.restore()
  const prompt = () => promptGave(promptRun({ sessionId: "full", cwd: desk, prompt: "What's next?" }, env))
  assert.doesNotMatch(prompt(), /out of date/u)
  assert.equal(prompt(), "")
  assert.deepEqual(await serve(call("desk_status")), reply("status"))
  writeFileSync(paths.text, "late result")
  assert.match((await serve(call("desk_status"))).content[1].text, /late result/u)
  assert.deepEqual(await serve(call("desk_status")), reply("status"))
})

test("cancellation during the named task's route check cannot consume the boot or its warning", async () => {
  for (const ready of [true, false]) {
    const dir = stateDir()
    const env = { COPILOT_AGENT_SESSION_ID: "routing" }
    const { paths } = startBoot({ key: "s:routing", env, stateDir: dir, spawn: fakeSpawn({ pid: null }).spawn, now: () => Date.now() - 5000 })
    if (ready) writeFileSync(paths.text, "ready step")
    const controller = new AbortController()
    const serve = withStartupBoot({
      callTool: async () => reply("status"), env, stateDir: dir, allowInTest: true,
      taskBoot: async () => { controller.abort(); return "push route" },
    })
    const task = { track: "ops", slug: "ship" }
    assert.deepEqual(await serve(call("task_focus", task, { signal: controller.signal })), reply("status"))
    assert.match((await serve(call("desk_status"))).content[1].text, ready ? /ready step/u : /out of date/u)
    assert.deepEqual(await serve(call("desk_status")), reply("status"))
    assert.equal((await serve(call("task_focus", task))).content[1].text, "push route")
  }
})

test("a retry that cannot select a new result never delivers the abandoned attempt", async () => {
  const { desk, env } = deskFixture("failed-retry")
  const dir = resolveDeskStateDir({ env })
  env.CLAUDE_PROJECT_DIR = desk
  const options = { key: serverBootKey(env), env, stateDir: dir, hostOptions: { budgetMs: 0 }, spawn: fakeSpawn({ pid: null }).spawn }
  const { paths } = startBoot(options)
  mkdirSync(`${paths.base}.current.${process.pid}.tmp`)
  mkdirSync(`${paths.start}.${process.pid}.tmp`)
  assert.equal(startBoot({ ...options, fresh: true }).state, "failed")
  fs.rmdirSync(`${paths.base}.current.${process.pid}.tmp`)
  fs.rmdirSync(`${paths.start}.${process.pid}.tmp`)
  writeFileSync(paths.text, "abandoned step")
  const serve = withStartupBoot({ callTool: async () => reply("status"), env, stateDir: dir, allowInTest: true })
  const first = await serve(call("desk_status"))
  assert.doesNotMatch(JSON.stringify(first), /abandoned step/u)
  assert.match(first.content[1].text, /out of date/u)
  const retry = startBoot({ ...options, fresh: true })
  writeFileSync(retry.paths.text, "new step")
  assert.match((await serve(call("desk_status"))).content[1].text, /new step/u)
})

test("a retry only delivers the new step whether an unrecorded detached boot finishes first or last", async () => {
  for (const oldFirst of [true, false]) {
    const dir = stateDir()
    const env = oldFirst ? { CLAUDE_PROJECT_DIR: ROOT } : { COPILOT_AGENT_SESSION_ID: "resumed" }
    const options = { key: serverBootKey(env), env, stateDir: dir, hostOptions: { budgetMs: 0 } }
    const old = fakeSpawn({ pid: null })
    const current = fakeSpawn()
    const first = startBoot({ ...options, spawn: old.spawn, now: () => Date.now() - 5000 })
    const serve = withStartupBoot({ callTool: async () => reply("status"), env, stateDir: dir, allowInTest: true, waitMs: 0 })
    assert.match((await serve(call("desk_status"))).content[1].text, /out of date/u)
    startBoot({ ...options, fresh: true, spawn: current.spawn })
    const publish = (attempt, step) => writeFileSync(attempt.calls[0].args[2], `Next: ${step}`)
    if (oldFirst) {
      publish(old, "old step")
      assert.deepEqual(await serve(call("desk_status")), reply("status"))
    }
    publish(current, "current step")
    if (!oldFirst) publish(old, "old step")
    assert.equal((await awaitBoot({ paths: first.paths })).boot, null)
    assert.equal(claimDelivery(first.paths), false)
    assert.match((await serve(call("desk_status"))).content[1].text, /Next: current step/u)
    assert.deepEqual(await serve(call("desk_status")), reply("status"))
  }
})

test("a prompt before Copilot resume cannot take an unconfirmed result, but a same-session Desk reply can", { skip: process.platform === "win32" }, async () => {
  const { desk, env } = deskFixture("copilot-interrupted")
  const sessionId = "interrupted"
  const options = { key: bootKey({ sessionId }), env, spawn: fakeSpawn({ pid: null }).spawn, now: () => Date.now() - 5000 }
  const { paths } = startBoot(options)
  writeFileSync(paths.text, "unconfirmed step")
  const prompt = () => promptGave(promptRun({ sessionId, cwd: desk, prompt: "What's next?" }, env))
  const first = prompt()
  assert.doesNotMatch(first, /unconfirmed step/u)
  assert.match(first, /desk_status/u)
  assert.equal(prompt(), "")
  const serve = withStartupBoot({ callTool: async () => reply("status"), env: { ...env, COPILOT_AGENT_SESSION_ID: sessionId }, stateDir: resolveDeskStateDir({ env }), allowInTest: true })
  assert.match((await serve(call("desk_status"))).content[1].text, /unconfirmed step/u)
  assert.deepEqual(await serve(call("desk_status")), reply("status"))
  const retry = startBoot({ ...options, fresh: true })
  assert.equal(retry.state, "started")
  writeFileSync(retry.paths.text, "Desk boot: ready\n")
  assert.match((await serve(call("desk_status"))).content[1].text, /Desk boot: ready/u)
})

for (const recorded of [false, true]) test(`a pre-resume prompt cannot claim a previous host's result ${recorded ? "with" : "without"} a session record`, { skip: process.platform === "win32" }, async () => {
  const { desk, env } = deskFixture("copilot-previous")
  const sessionId = "previous"
  if (recorded) recordCopilotSession({ sessionId, folder: desk, env })
  const options = { key: bootKey({ sessionId }), env, spawn: fakeSpawn().spawn, hostOptions: { budgetMs: 0 } }
  const { paths } = startBoot(options)
  writeFileSync(paths.text, "old host's step")
  const prompt = promptGave(promptRun({ sessionId, cwd: desk, prompt: "What's next?" }, env))
  assert.doesNotMatch(prompt, /old host's step/u)
  assert.equal(wasDelivered(paths), false)
  recordCopilotSession({ sessionId, folder: desk, source: "resume", env })
  const retry = startBoot({ ...options, fresh: true })
  writeFileSync(retry.paths.text, "new host's step")
  const serve = withStartupBoot({ callTool: async () => reply("status"), env: { ...env, COPILOT_AGENT_SESSION_ID: sessionId }, stateDir: resolveDeskStateDir({ env }), allowInTest: true })
  assert.match((await serve(call("desk_status"))).content[1].text, /new host's step/u)
  assert.deepEqual(await serve(call("desk_status")), reply("status"))
})

for (const code of ["ENOENT", "EACCES"]) {
  test(`a long program path leaves ${code} in both the first Desk reply and the saved boot result`, { skip: code === "EACCES" && process.platform === "win32" }, async () => {
    const dir = stateDir()
    const program = path.join(dir, "x".repeat(120), "node")
    mkdirSync(path.dirname(program), { recursive: true })
    if (code === "EACCES") writeFileSync(program, "not executable", { mode: 0o600 })
    const env = { COPILOT_AGENT_SESSION_ID: "refused" }
    const paths = bootPaths({ stateDir: dir, key: "s:refused" })
    const spawn = (_file, args, options) => nodeSpawn(program, args, options)
    const callTool = withStartupBoot({
      callTool: async () => reply("status"),
      env,
      stateDir: dir,
      allowInTest: true,
      start: (options) => startBoot({ ...options, spawn, hostOptions: { budgetMs: 0 } }),
    })
    const first = await callTool(call("desk_status", { detail: true }))
    assert.deepEqual(await callTool(call("desk_status")), reply("status"))
    const saved = readFileSync(paths.text, "utf8")
    assert.match(saved, new RegExp(`\\b${code}\\b`, "u"))
    assert.deepEqual(vagueFailuresIn(saved), [])
    assert.match(saved, /^Desk boot: it could not start because Node reported .{1,120}\. Call desk_status for the desk's state\.\n$/u)
    assert.ok(first.content[1].text.endsWith(saved.trimEnd()), first.content[1].text)
  })
}

test("the server's first Desk tool reply carries the boot a hook did not deliver, once, and only appends to the reply", async () => {
  const dir = stateDir()
  const env = { COPILOT_AGENT_SESSION_ID: "srv-1", DESK_PLUGIN_ROOT: plugin }
  const paths = bootPaths({ stateDir: dir, key: "s:srv-1" })
  const { spawn } = fakeSpawn()
  startBoot({ key: "s:srv-1", env: {}, stateDir: dir, spawn })
  writeFileSync(paths.text, "Desk boot: ready | desk /d\n")
  const callTool = withStartupBoot({ callTool: async () => reply("status"), env, stateDir: dir, allowInTest: true, pause: noWait })
  const first = await callTool(call("desk_status"))
  assert.equal(first.content[0].text, "status", "the tool's own text is untouched and first")
  assert.match(first.content[1].text, /^Desk boot \(session start/u)
  assert.match(first.content[1].text, /Desk boot: ready \| desk \/d/u)
  const second = await callTool(call("desk_status"))
  assert.equal(second.content.length, 1, "delivered once")
  assert.equal(wasDelivered(paths), true)
})

test("a boot a hook already delivered is not delivered again, and an error reply is returned as it is", async () => {
  const dir = stateDir()
  const env = { COPILOT_AGENT_SESSION_ID: "srv-2" }
  const paths = bootPaths({ stateDir: dir, key: "s:srv-2" })
  startBoot({ key: "s:srv-2", env: {}, stateDir: dir, spawn: fakeSpawn().spawn })
  writeFileSync(paths.text, "boot\n")
  claimDelivery(paths)
  const callTool = withStartupBoot({ callTool: async () => reply("ok"), env, stateDir: dir, allowInTest: true, pause: noWait })
  assert.equal((await callTool(call("desk_status"))).content.length, 1)
  const failing = withStartupBoot({ callTool: async () => ({ isError: true, content: [{ type: "text", text: "no" }] }), env: { COPILOT_AGENT_SESSION_ID: "srv-3" }, stateDir: dir, allowInTest: true, pause: noWait })
  assert.deepEqual(await failing(call("task_update")), { isError: true, content: [{ type: "text", text: "no" }] })
  const aborted = withStartupBoot({ callTool: async () => reply("ok"), env: { COPILOT_AGENT_SESSION_ID: "srv-4" }, stateDir: dir, allowInTest: true, pause: noWait })
  assert.equal((await aborted(call("desk_status", {}, { signal: { aborted: true } }))).content.length, 1)
})

test("with no hook, the first tool reply starts the boot and waits for it; a boot that has not finished is said so and delivered later", async () => {
  const dir = stateDir()
  const env = { COPILOT_AGENT_SESSION_ID: "srv-5", DESK_PLUGIN_ROOT: plugin }
  const starts = []
  const paths = bootPaths({ stateDir: dir, key: "s:srv-5" })
  const start = (options) => {
    starts.push(options)
    return startBoot({ ...options, spawn: fakeSpawn().spawn })
  }
  const callTool = withStartupBoot({
    callTool: async () => reply("status"),
    env,
    stateDir: dir,
    allowInTest: true,
    start,
    waitMs: 100,
    pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  })
  const first = await callTool(call("desk_status"))
  assert.equal(starts.length, 1)
  assert.ok(starts[0].script.endsWith(path.join("mcp", "scripts", "session-boot.js")))
  assert.equal(starts[0].sessionId, "srv-5")
  assert.match(first.content[1].text, /^Desk's boot has not finished or did not leave a result\./u)
  // It arrives with a later reply once it exists, without another wait.
  writeFileSync(paths.text, "now here\n")
  const later = await callTool(call("desk_status"))
  assert.match(later.content[1].text, /now here/u)
  assert.equal(starts.length, 1, "started once")
})

test("a server with no session key, or with automatic boots off, answers exactly as before", async () => {
  const inner = async () => reply("ok")
  assert.equal(withStartupBoot({ callTool: inner, env: {}, stateDir: stateDir(), allowInTest: true }), inner)
  assert.equal(withStartupBoot({ callTool: inner, env: { COPILOT_AGENT_SESSION_ID: "x", DESK_AUTO_BOOT: "0" }, stateDir: stateDir(), allowInTest: true }), inner)
  assert.equal(withStartupBoot({ callTool: inner, env: { COPILOT_AGENT_SESSION_ID: "x" }, stateDir: stateDir() }), inner, "a node:test run")
})

test("a task_focus reply carries the task's push route once per task, from the boot for that one task", async () => {
  const dir = stateDir()
  const env = { COPILOT_AGENT_SESSION_ID: "srv-6" }
  const paths = bootPaths({ stateDir: dir, key: "s:srv-6" })
  startBoot({ key: "s:srv-6", env: {}, stateDir: dir, spawn: fakeSpawn().spawn })
  writeFileSync(paths.text, "boot\n")
  claimDelivery(paths)
  const asked = []
  const taskBoot = async ({ track, slug }) => {
    asked.push(`${track}/${slug}`)
    return slug === "quiet" ? "" : `Push routes for ${track}/${slug}: gh as someone`
  }
  const callTool = withStartupBoot({ callTool: async () => reply("focused"), env, stateDir: dir, allowInTest: true, taskBoot, pause: noWait })
  const first = await callTool(call("task_focus", { track: "ops", slug: "ship" }))
  assert.equal(first.content[1].text, "Push routes for ops/ship: gh as someone")
  assert.equal((await callTool(call("task_focus", { track: "ops", slug: "ship" }))).content.length, 1, "once per task")
  assert.equal((await callTool(call("task_focus", { track: "ops", slug: "quiet" }))).content.length, 1, "no text, nothing appended")
  assert.equal((await callTool(call("task_focus", { clear: true }))).content.length, 1)
  assert.equal((await callTool(call("task_update", { track: "ops", slug: "other" }))).content.length, 1)
  assert.deepEqual(asked, ["ops/ship", "ops/quiet"])
  const throwing = withStartupBoot({ callTool: async () => reply("focused"), env, stateDir: dir, allowInTest: true, taskBoot: async () => { throw new Error("x") }, pause: noWait })
  assert.equal((await throwing(call("task_focus", { track: "a", slug: "b" }))).content.length, 1, "a failing route check never fails the reply")
})

test("a delayed boot never saves log excerpts or replays stale recovery advice on a later reply or doctor report", async () => {
  for (const name of ["desk_ready", "desk_doctor"]) {
    const dir = stateDir()
    const env = { COPILOT_AGENT_SESSION_ID: name }
    const key = `s:${name}`
    const paths = bootPaths({ stateDir: dir, key })
    startBoot({ key, env, stateDir: dir, spawn: fakeSpawn().spawn })
    const result = { status: "ready", desk_log_conflicts: [{ path: "t/job/log.md", reason: "Private passage. Run git restore -- t/job/log.md" }] }
    assert.equal(await runBootCli({ argv: ["--deliver", paths.text], env, bootFn: async () => result }), 0)
    const cached = readFileSync(paths.text, "utf8")
    assert.match(cached, /at startup.*desk_ready/u)
    const first = withStartupBoot({ callTool: async () => reply("no current conflicts"), env, stateDir: dir, allowInTest: true })
    const delivered = await first(call(name))
    assert.match(delivered.content[1].text, /Desk boot: ready/u)
    for (const text of [cached, delivered.content[1].text]) assert.doesNotMatch(text, /Private passage|git restore|t\/job|Waiting log:/u)
  }
})

test("the boot script's --deliver writes its text to the file, renamed into place, and prints nothing", async () => {
  const file = path.join(fresh("deliver"), "out.txt")
  const out = []
  const code = await runBootCli({ argv: ["--deliver", file], env: {}, io: { stdout: { write: (chunk) => out.push(chunk) } }, bootFn: async () => ({ boot_complete: true, status: "ready", degraded: [], pending: [], instructions: [], root: null, host: null }) })
  assert.equal(code, 0)
  assert.deepEqual(out, [])
  assert.match(readFileSync(file, "utf8"), /^Desk boot: ready/u)
  // A file that cannot be written does not throw: the reader sees the boot end without a result.
  const blocked = path.join(fresh("blocked"), "x")
  writeFileSync(path.dirname(blocked), "a file where a folder should be")
  assert.equal(await runBootCli({ argv: ["--deliver", blocked], env: {}, io: { stdout: { write: () => {} } }, bootFn: async () => ({ boot_complete: true, status: "ready", degraded: [], pending: [], instructions: [], root: null, host: null }) }), 0)
})

// The real hooks, against a fixture desk and the real boot script.
function deskFixture(name) {
  const home = fresh(name)
  const desk = path.join(home, "desk")
  mkdirSync(path.join(desk, "_meta"), { recursive: true })
  mkdirSync(path.join(desk, "_archive"), { recursive: true })
  writeFileSync(path.join(desk, "AGENTS.md"), "# Desk\n")
  const fixture = path.join(home, "boot-fixture.cjs")
  writeFileSync(fixture, 'module.exports = { checks: [], startFactory: async () => true, migrationLine: async () => "" };\n')
  const env = bootFixtureEnv({
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    DESK: desk,
    DESK_BOOT_VERSION_CHECK: "0",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  }, fixture)
  return { home, desk, env }
}

for (const host of ["claude", "copilot"]) {
  for (const cutOff of [true, false]) test(`${host}: a registered hook ${cutOff ? "interrupted at its final answer" : "that finishes"} leaves one warning for desk_status`, { skip: process.platform === "win32" }, async () => {
    const { desk, env, home } = deskFixture(`cut-${host}`)
    const copilot = host === "copilot"
    const sessionId = "cut"
    Object.assign(env, { CLAUDE_PROJECT_DIR: desk, CLAUDE_PLUGIN_ROOT: plugin, PLUGIN_ROOT: plugin })
    const hooks = JSON.parse(readFileSync(path.join(plugin, "hooks", copilot ? "copilot-hooks.json" : "hooks.json"), "utf8")).hooks
    const command = copilot ? hooks.sessionStart[0].bash : hooks.SessionStart[0].hooks[0].command
    const cut = path.join(home, "cut.cjs")
    writeFileSync(cut, `const cp = require("node:child_process");
const spawn = cp.spawn;
cp.spawn = (command, args, options) => {
  if (args[1] !== "--deliver") return spawn(command, args, options);
  require("node:fs").writeFileSync(args[2].replace(/\\.txt$/, ".start"), JSON.stringify({ at: Date.now() - 5000, pid: null }));
  return {};
};
require("node:module").syncBuiltinESMExports();
if (${cutOff}) process.stdout.write = () => process.kill(process.pid, "SIGKILL");
`)
    const result = spawnSync(copilot ? "bash" : "sh", ["-c", command], {
      cwd: desk, input: JSON.stringify({ cwd: desk, sessionId, session_id: sessionId }),
      env: { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS} --require=${JSON.stringify(cut)}` }, encoding: "utf8", timeout: 30_000,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout, /out of date/u)
    if (!cutOff) assert.match(result.stdout, /Call desk_status/u)
    if (copilot) env.COPILOT_AGENT_SESSION_ID = sessionId
    const dir = resolveDeskStateDir({ env })
    const paths = bootPaths({ key: serverBootKey(env), stateDir: dir })
    assert.equal(JSON.parse(readFileSync(paths.start)).pid, null)
    const serve = withStartupBoot({ callTool: async () => reply("status"), env, stateDir: dir, allowInTest: true })
    assert.match((await serve(call("desk_status"))).content[1].text, /out of date/u)
    assert.deepEqual(await serve(call("desk_status")), reply("status"))
  })

  test(`${host}: file input lets the boot bring in another machine's next step`, { skip: process.platform === "win32" }, async () => {
    const { desk, elsewhere } = await mkShared()
    const task = { track: "ops", slug: "ship" }
    const writer = { deskRoot: elsewhere, schedulePush: () => {} }
    await task_create({ ...writer, input: { ...task, title: "Ship", body: "**Next step:** prepare the parcel\n" } })
    git(elsewhere, ["push", "origin", "main"])
    git(desk, ["pull", "--ff-only"])
    mkdirSync(path.join(desk, "_meta"), { recursive: true })
    mkdirSync(path.join(desk, "_archive"), { recursive: true })
    await task_update({ ...writer, input: { ...task, next_step: "collect the receipt" } })
    git(elsewhere, ["push", "origin", "main"])
    const card = path.join(desk, "ops", "ship", "task.md")
    assert.match(readFileSync(card, "utf8"), /prepare the parcel/u)

    const { home, env } = deskFixture(host)
    Object.assign(env, { DESK: desk, CLAUDE_PROJECT_DIR: desk, CLAUDE_PLUGIN_ROOT: plugin, PLUGIN_ROOT: plugin })
    const sessionId = "file-input"
    const file = path.join(home, "in.json")
    writeFileSync(file, JSON.stringify({ sessionId, session_id: sessionId, cwd: desk, source: "startup" }))
    const fd = openSync(file, "r")
    let context
    try {
      const result = spawnSync(process.execPath, [path.join(plugin, "hooks", `${host}-session-start.cjs`)], {
        cwd: desk, env, stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 60_000,
      })
      assert.equal(result.status, 0, result.stderr || result.signal)
      const answer = JSON.parse(result.stdout)
      context = (host === "claude" ? answer.hookSpecificOutput : answer).additionalContext
    } finally {
      closeSync(fd)
    }
    const key = bootKey(host === "claude" ? { folder: desk } : { sessionId })
    const paths = bootPaths({ stateDir: resolveDeskStateDir({ env }), key })
    const { boot, reason } = await awaitBoot({ paths, waitMs: 60_000 })
    assert.ok(boot, reason)
    assert.match(boot.text, /collect the receipt/u)
    assert.doesNotMatch(boot.text, /prepare the parcel/u)
    assert.match(readFileSync(card, "utf8"), /collect the receipt/u)
    if (host === "copilot") env.COPILOT_AGENT_SESSION_ID = sessionId
    const serve = withStartupBoot({ callTool: async () => reply("status"), env, stateDir: resolveDeskStateDir({ env }), allowInTest: true })
    const status = await serve(call("desk_status"))
    const delivered = [context, ...status.content.map(({ text }) => text)].join("\n")
    assert.match(delivered, /collect the receipt/u)
    assert.doesNotMatch(delivered, /prepare the parcel/u)
  })
}

// Starts the session's boot the way a hook would and waits for its result, so a hook test does not depend on how fast the host starts Node.
async function bootAhead({ env, key, folder, sessionId }) {
  const stateDir = path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk")
  // This test process stands in for the same Copilot host on both sides of a late delivery.
  const host = `${process.pid} 1 08:25 Wed Dec 23 23:00:03 2026 /bin/copilot-runtime --stdio`
  const hostOptions = { parentPid: process.pid, inspect: () => host }
  const { paths } = startBoot({ key, folder, sessionId, env, stateDir, hostOptions })
  const { boot } = await awaitBoot({ paths, waitMs: 120_000 })
  assert.ok(boot, "the boot finished")
  if (process.platform !== "win32") {
    writeFileSync(path.join(env.HOME, "ps"), `#!/bin/sh\necho '${host}'\n`, { mode: 0o755 })
    env.PATH = `${env.HOME}:${env.PATH}`
  }
}

test("the Copilot first-prompt hook runs the boot itself and hands the agent its result, once", async () => {
  const { desk, env } = deskFixture("copilot-hook")
  const run = (script, input) => {
    const result = spawnSync(process.execPath, [path.join(plugin, "hooks", script)], { input: JSON.stringify(input), env, encoding: "utf8", timeout: 60_000 })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  await bootAhead({ env, key: bootKey({ sessionId: "hook-1" }), folder: desk, sessionId: "hook-1" })
  const first = run("copilot-boot-prompt.cjs", { sessionId: "hook-1", cwd: desk, prompt: "hi" })
  if (process.platform === "win32") {
    assert.ok(first.additionalContext.startsWith(`${WINDOWS_BOOT_LINE}\n\n`), "a Windows hook starts no boot: the Desk server does, with the first tool reply")
  } else {
    assert.match(first.additionalContext, /^Desk boot \(session start, [\d.]+ s; /u)
    assert.match(first.additionalContext, /Desk boot: (ready|degraded|setup_required)/u)
  }
  assert.match(first.additionalContext, /load the `plain-language` skill and follow it/u, "first prompt also carries the Plain Language pointer")
  assert.ok(first.additionalContext.includes(SHARED_COMPUTER_RULE), "and how to stop only its own processes")
  assert.doesNotMatch(first.additionalContext, /session-boot/u, "the agent is never told to run the script")
  assert.deepEqual(run("copilot-boot-prompt.cjs", { sessionId: "hook-1", cwd: desk, prompt: "again" }), {}, "once per session")
  // When sessionStart already claimed the boot (as on older Copilot builds), the first prompt still carries the Plain Language pointer once.
  await bootAhead({ env, key: bootKey({ sessionId: "hook-claimed" }), folder: desk, sessionId: "hook-claimed" })
  claimDelivery(bootPaths({ stateDir: path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk"), key: bootKey({ sessionId: "hook-claimed" }) }))
  const afterSessionStart = run("copilot-boot-prompt.cjs", { sessionId: "hook-claimed", cwd: desk, prompt: "hi" })
  assert.match(afterSessionStart.additionalContext, /load the `plain-language` skill and follow it/u)
  assert.doesNotMatch(afterSessionStart.additionalContext, /Desk boot/u)
  assert.deepEqual(run("copilot-boot-prompt.cjs", { sessionId: "hook-claimed", cwd: desk, prompt: "again" }), {}, "once per session after claimed boot")
  const session = run("copilot-session-start.cjs", { sessionId: "hook-1", cwd: desk, source: "new" })
  assert.doesNotMatch(session.additionalContext, /Desk boot \(Desk ran it/u, "sessionStart after the prompt hook adds no second copy")
  assert.match(session.additionalContext, /Desk runs the session boot itself, so there is nothing for you to run/u)
  assert.ok(session.additionalContext.includes(SHARED_COMPUTER_RULE), "sessionStart says how to stop only its own processes")
  // A resumed session boots afresh and gets its result in the sessionStart context.
  const resumed = run("copilot-session-start.cjs", { sessionId: "hook-1", cwd: desk, source: "resume" })
  if (process.platform === "win32") assert.doesNotMatch(resumed.additionalContext, /Desk boot \(Desk ran it/u)
  else assert.match(resumed.additionalContext, /Desk boot \(session start|Desk's boot is still running/u)
  // A folder that is no desk (with no desk bound anywhere) gets no boot.
  const elsewhere = path.join(path.dirname(desk), "no-desk")
  mkdirSync(elsewhere, { recursive: true })
  const { DESK: _bound, ...unbound } = env
  const bare = spawnSync(process.execPath, [path.join(plugin, "hooks", "copilot-boot-prompt.cjs")], { input: JSON.stringify({ sessionId: "hook-2", cwd: elsewhere, prompt: "hi" }), env: { ...unbound, HOME: elsewhere, USERPROFILE: elsewhere }, encoding: "utf8", timeout: 60_000 })
  // It still learns, once, how to stop only its own processes (ourostack/desk#4337).
  const told = JSON.parse(bare.stdout).additionalContext
  assert.ok(told.includes(SHARED_COMPUTER_RULE))
  assert.doesNotMatch(told, /Desk boot|Desk's boot/u)
  const bareAgain = spawnSync(process.execPath, [path.join(plugin, "hooks", "copilot-boot-prompt.cjs")], { input: JSON.stringify({ sessionId: "hook-2", cwd: elsewhere, prompt: "again" }), env: { ...unbound, HOME: elsewhere, USERPROFILE: elsewhere }, encoding: "utf8", timeout: 60_000 })
  assert.deepEqual(JSON.parse(bareAgain.stdout), {}, "once per session")
  // A headless evaluator and a payload with no session id get no boot either.
  const headless = spawnSync(process.execPath, [path.join(plugin, "hooks", "copilot-boot-prompt.cjs")], { input: JSON.stringify({ sessionId: "hook-3", cwd: desk }), env: { ...env, DESK_FACTORY_HEADLESS: "1" }, encoding: "utf8", timeout: 60_000 })
  assert.deepEqual(JSON.parse(headless.stdout), {})
  assert.deepEqual(run("copilot-boot-prompt.cjs", { cwd: desk }), {}, "no session id, no key")
})

test("a desk bound after a Copilot session's first prompt still gets the boot's line, once, and what every session is told isn't repeated", () => {
  const { desk, env } = deskFixture("copilot-late-desk")
  const elsewhere = path.join(path.dirname(desk), "not-yet-a-desk")
  mkdirSync(elsewhere, { recursive: true })
  const { DESK: _bound, ...unbound } = env
  // Windows gives its boot line straight away; the claim it shares with the other systems is what this checks.
  const code = `Object.defineProperty(process, "platform", { value: "win32" }); require(${JSON.stringify(path.join(plugin, "hooks", "copilot-boot-prompt.cjs"))})`
  const prompt = (extra) => {
    const result = spawnSync(process.execPath, ["-e", code], { input: JSON.stringify({ sessionId: "late-desk", cwd: elsewhere, prompt: "hi" }), env: { ...unbound, HOME: elsewhere, USERPROFILE: elsewhere, ...extra }, encoding: "utf8", timeout: 60_000 })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout).additionalContext ?? ""
  }
  const before = prompt({})
  assert.ok(before.includes(SHARED_COMPUTER_RULE))
  assert.ok(!before.includes(WINDOWS_BOOT_LINE))
  assert.equal(prompt({ DESK: desk }), WINDOWS_BOOT_LINE)
  assert.equal(prompt({ DESK: desk }), "")
})

test("a first Copilot prompt that is stopped or fails while it waits for the boot leaves what every session is told for the next one", { skip: process.platform === "win32" ? "a Windows hook doesn't wait for the boot" : false }, async () => {
  for (const how of ["stop", "fail"]) {
    const { desk, env } = deskFixture(`copilot-cut-off-${how}`)
    const sessionId = `cut-off-${how}`
    const input = JSON.stringify({ sessionId, cwd: desk, prompt: "hi" })
    const hook = path.join(plugin, "hooks", "copilot-boot-prompt.cjs")
    // Ends the hook as it takes the boot's text: after the wait, and before the answer.
    await bootAhead({ env, key: bootKey({ sessionId }), folder: desk, sessionId })
    const cut = path.join(path.dirname(desk), "cut.cjs")
    writeFileSync(cut, `const trimEnd = String.prototype.trimEnd;
String.prototype.trimEnd = function () {
  if (this.startsWith("Desk boot: ")) ${how === "stop" ? 'process.kill(process.pid, "SIGKILL")' : 'throw new Error("cut off")'};
  return trimEnd.call(this);
};
`)
    const first = spawnSync(process.execPath, ["--require", cut, hook], { input, env, encoding: "utf8", timeout: 60_000 })
    assert.equal(first.stdout, how === "stop" ? "" : "{}\n", first.stderr)
    const next = () => JSON.parse(spawnSync(process.execPath, [hook], { input, env, encoding: "utf8", timeout: 60_000 }).stdout).additionalContext ?? ""
    assert.ok(next().includes(SHARED_COMPUTER_RULE), how)
    assert.ok(!next().includes(SHARED_COMPUTER_RULE), how)
  }
})

// Copilot reads a hook's answer only once the hook has ended, and throws it away when it stops the hook at its limit.
const STOPPED = {
  "as its answer goes out": `const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => { write(...args); process.kill(process.pid, "SIGKILL"); };
`,
  "after its answer, just before it ends": `process.on("exit", () => process.kill(process.pid, "SIGKILL"));
`,
  "with nobody left to read it": `process.stdout.write = () => { process.stdout.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })); };
`,
}
const promptHook = path.join(plugin, "hooks", "copilot-boot-prompt.cjs")
const promptRun = (input, env, ...args) => spawnSync(process.execPath, [...args, promptHook], { input: JSON.stringify(input), env, encoding: "utf8", timeout: 60_000 })
const promptGave = (result) => JSON.parse(result.stdout).additionalContext ?? ""
const times = (text, part) => text.split(part).length - 1

for (const [when, script] of Object.entries(STOPPED)) {
  test(`a Copilot prompt hook stopped ${when} leaves everything it gave once for the next prompt`, () => {
    const { desk, env } = deskFixture("copilot-unread")
    const cut = path.join(path.dirname(desk), "cut.cjs")
    writeFileSync(cut, script)
    const elsewhere = path.join(path.dirname(desk), "no-desk-here")
    mkdirSync(elsewhere, { recursive: true })
    const { DESK: _bound, ...unbound } = env
    const away = { ...unbound, HOME: elsewhere, USERPROFILE: elsewhere }
    setNote(away, "unread", "about the last turn")
    for (const [input, wanted] of [
      [{ sessionId: "unread", cwd: elsewhere, prompt: "hi" }, [SHARED_COMPUTER_RULE, "about the last turn"]],
      [{ sessionId: "unread-child", agentId: "unread-child", parentAgentId: "p", cwd: elsewhere, prompt: "hi" }, [SHARED_COMPUTER_RULE]],
    ]) {
      assert.notEqual(promptRun(input, away, "--require", cut).status, 0, `${input.sessionId}: the hook was stopped`)
      const next = promptGave(promptRun(input, away))
      for (const part of wanted) assert.equal(times(next, part), 1, `${input.sessionId}: ${part}`)
      assert.equal(promptGave(promptRun(input, away)), "", `${input.sessionId}: and only once`)
    }
  })

  test(`a Copilot prompt hook stopped ${when} leaves the boot's result and its lines for the next prompt`, async () => {
    const { desk, env } = deskFixture("copilot-unread-boot")
    const cut = path.join(path.dirname(desk), "cut.cjs")
    writeFileSync(cut, script)
    const sessionId = "unread-boot"
    const windows = process.platform === "win32"
    if (!windows) await bootAhead({ env, key: bootKey({ sessionId }), folder: desk, sessionId })
    const input = { sessionId, cwd: desk, prompt: "hi" }
    assert.notEqual(promptRun(input, env, "--require", cut).status, 0)
    assert.equal(times(promptGave(promptRun(input, env)), windows ? WINDOWS_BOOT_LINE : "Desk boot (session start"), 1)
    assert.equal(promptGave(promptRun(input, env)), "", "and only once")
  })
}

test("two Copilot prompt hooks that overlap, or a hook and a Desk reply, give each thing once between them", { skip: process.platform === "win32" ? "a Windows hook doesn't hand over the boot" : false }, async () => {
  const { desk, env } = deskFixture("copilot-overlap")
  const sessionId = "overlap"
  await bootAhead({ env, key: bootKey({ sessionId }), folder: desk, sessionId })
  setNote(env, sessionId, "about the last turn")
  // Holds the hook open once its answer is out, until its input file is gone.
  const open = path.join(path.dirname(desk), "open")
  const hold = path.join(path.dirname(desk), "hold.cjs")
  writeFileSync(open, "")
  writeFileSync(hold, `const fs = require("node:fs");
const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(open)})) clearInterval(wait); }, 20);
`)
  const input = { sessionId, cwd: desk, prompt: "hi" }
  const first = nodeSpawn(process.execPath, ["--require", hold, promptHook], { env, stdio: ["pipe", "pipe", "inherit"] })
  const ended = once(first, "close")
  let said = ""
  const answered = new Promise((resolve) => first.stdout.on("data", (chunk) => { said += chunk; if (said.endsWith("\n")) resolve() }))
  first.stdin.end(JSON.stringify(input))
  await answered
  assert.equal(promptGave(promptRun(input, env)), "", "a second prompt while the first hook is still running")
  const paths = bootPaths({ stateDir: resolveDeskStateDir({ env }), key: bootKey({ sessionId }) })
  assert.equal(claimDelivery(paths), false, "a Desk reply while the first hook is still running")
  rmSync(open)
  await ended
  for (const part of [SHARED_COMPUTER_RULE, "Desk boot (session start", "about the last turn"]) assert.equal(times(JSON.parse(said).additionalContext, part), 1, part)
  assert.equal(promptGave(promptRun(input, env)), "")
})

test("what can't be recorded as given isn't given with every Copilot prompt", { skip: process.platform === "win32" ? "a Windows hook doesn't hand over the boot" : false }, async () => {
  const { desk, env } = deskFixture("copilot-unrecorded")
  const sessionId = "unrecorded"
  await bootAhead({ env, key: bootKey({ sessionId }), folder: desk, sessionId })
  setNote(env, sessionId, "about the last turn")
  // A full disk: a claim's file can be made, but nothing can be written in it. The folder itself still looks writable.
  const full = path.join(path.dirname(desk), "full.cjs")
  writeFileSync(full, `const fs = require("node:fs");
const write = fs.writeFileSync;
fs.writeFileSync = (file, content, ...rest) => { if (/^\\d+-\\d+$/u.test(content)) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); return write(file, content, ...rest); };
`)
  const input = { sessionId, cwd: desk, prompt: "hi" }
  for (let i = 0; i < 2; i += 1) assert.equal(promptGave(promptRun(input, env, "--require", full)), "")
  const next = promptGave(promptRun(input, env))
  for (const part of [SHARED_COMPUTER_RULE, "Desk boot (session start", "about the last turn"]) assert.equal(times(next, part), 1, part)
})

test("a subagent's first prompt gets one short child line and no boot, and the main session start points at Plain Language", () => {
  const { desk, env } = deskFixture("copilot-child")
  const run = (script, input) => {
    const result = spawnSync(process.execPath, [path.join(plugin, "hooks", script)], { input: JSON.stringify(input), env, encoding: "utf8", timeout: 60_000 })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const child = { sessionId: "child-1", agentId: "child-1", parentAgentId: "parent-1", cwd: desk, prompt: "do the brief" }
  const first = run("copilot-boot-prompt.cjs", child)
  assert.match(first.additionalContext, /child agent, so follow your brief and skip Desk's startup/u)
  assert.match(first.additionalContext, /Send nothing in someone's name on another agent's yes\./u)
  assert.match(first.additionalContext, /load the `plain-language` skill/u)
  assert.ok(first.additionalContext.includes(SHARED_COMPUTER_RULE), "a hand-written brief may not say how to stop a process")
  assert.ok(Buffer.byteLength(first.additionalContext) < 950, "the child line stays short")
  assert.doesNotMatch(first.additionalContext, /Desk boot/u, "a child agent gets no boot")
  assert.deepEqual(run("copilot-boot-prompt.cjs", { ...child, prompt: "next message" }), {}, "once per child")
  const session = run("copilot-session-start.cjs", { sessionId: "main-1", cwd: desk, source: "new" })
  assert.match(session.additionalContext, /load the `plain-language` skill and follow it/u)
})

test("the Claude hook starts the boot and carries its head after the startup line, leaving the rest for the first Desk tool reply", async () => {
  const { desk, env } = deskFixture("claude-hook")
  const long = Object.assign({}, env, { CLAUDE_PROJECT_DIR: desk, CLAUDE_PLUGIN_ROOT: plugin })
  const foundation = path.join(plugin, "skills", "using-desk", "SKILL.md")
  const result = spawnSync(process.execPath, [path.join(plugin, "hooks", "claude-session-start.cjs"), foundation], { env: long, encoding: "utf8", timeout: 60_000, cwd: desk })
  assert.equal(result.status, 0, result.stderr)
  const text = JSON.parse(result.stdout).hookSpecificOutput.additionalContext
  // A slow host may not have finished within the hook's wait; then the hook says so and the first tool reply carries the result.
  const boot = text.search(/Desk boot \(session start|Desk's boot is still running|Desk's boot starts with your first Desk tool reply/u)
  assert.ok(boot > text.indexOf("Desk startup:"), `the startup line leads: ${JSON.stringify(text.slice(0, 1500))}`)
  assert.ok(boot < text.indexOf("Within the human's intent"), "the boot comes before the foundation")
  assert.doesNotMatch(text, /session-boot/u)
  const paths = bootPaths({ stateDir: path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk"), key: `f:${desk}` })
  // A Windows hook starts no boot, so there is nothing on disk until the Desk server starts it.
  if (process.platform !== "win32") assert.ok((await awaitBoot({ paths, waitMs: 120_000 })).boot, "the boot's own result lands on disk for the first tool reply")
})

test("a start leaves old boot files behind, tolerates a spawn that fails or has no pid, and gives up on a key it cannot use", async () => {
  const dir = stateDir()
  const old = bootPaths({ stateDir: dir, key: "s:old" })
  mkdirSync(path.dirname(old.text), { recursive: true })
  writeFileSync(old.text, "old\n")
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000)
  utimesSync(old.text, eightDaysAgo, eightDaysAgo)
  const noPid = startBoot({ key: "s:nopid", env: {}, stateDir: dir, spawn: fakeSpawn({ pid: null }).spawn })
  assert.equal(noPid.state, "started")
  assert.equal(existsSync(old.text), false, "a week-old result is cleared")
  assert.equal(JSON.parse(readFileSync(noPid.paths.start, "utf8")).pid, null, "no pid to record")
  const throws = startBoot({ key: "s:throws", env: {}, stateDir: dir, spawn: () => { throw new Error("EAGAIN\nmore") } })
  assert.equal(throws.state, "failed")
  assert.match(readFileSync(throws.paths.text, "utf8"), /^Desk boot: it could not start because Node reported EAGAIN\./u)
  // A real spawn of a missing program returns a child with no pid and reports the failure a moment later.
  const erroring = startBoot({ key: "s:error-event", env: {}, stateDir: dir, spawn: (_file, args, options) => nodeSpawn(path.join(dir, "no-such-node"), args, options) })
  assert.equal(erroring.state, "started", "the failure is not known yet")
  assert.match((await awaitBoot({ paths: erroring.paths, waitMs: 5000 })).boot?.text ?? "still running", /^Desk boot: it could not start because Node reported spawn .*ENOENT\./u)
  const unusable = { toString() { throw new Error("no key") } }
  assert.deepEqual(startBoot({ key: unusable, env: {}, stateDir: dir, spawn: fakeSpawn().spawn }), { state: "failed", paths: null })
  // With no state folder named, the one the environment points at is used.
  const viaEnv = startBoot({ key: "s:via-env", env: process.env, spawn: fakeSpawn().spawn })
  assert.equal(viaEnv.state, "started")
  assert.ok(viaEnv.paths.start.startsWith(path.join(process.env.XDG_STATE_HOME, "ouroboros-skills", "desk")))
})

test("a boot with an unreadable start gets time to record its PID, and its duration is left out", async () => {
  const dir = stateDir()
  const odd = bootPaths({ stateDir: dir, key: "s:odd" })
  mkdirSync(path.dirname(odd.start), { recursive: true })
  writeFileSync(odd.start, JSON.stringify({ at: "soon", pid: "me" }))
  assert.deepEqual(await awaitBoot({ paths: odd, waitMs: 0 }), { boot: null, reason: "running" })
  assert.equal(bootAgeSeconds(odd), undefined)
  writeFileSync(odd.start, "")
  const old = new Date(Date.now() - 5000)
  utimesSync(odd.start, old, old)
  assert.deepEqual(await awaitBoot({ paths: odd }), { boot: null, reason: "ended" })
  writeFileSync(odd.text, "done\n")
  assert.deepEqual(await awaitBoot({ paths: odd, waitMs: 0 }), { boot: { text: "done\n", seconds: null }, reason: "ready" })
})

test("a long boot with no line break is cut at the room it has", () => {
  const cut = bootContext({ boot: { text: "x".repeat(5000), seconds: 1.5 }, maxChars: 900 })
  assert.equal(cut.whole, false)
  assert.ok(cut.text.length <= 900)
  assert.match(cut.text, /\[The rest of the boot arrives with your first Desk tool reply\.\]$/u)
})

test("the server leaves a reply with no content list as it was, names its own script when no plugin folder is known, and says nothing twice about a boot still running", async () => {
  const dir = stateDir()
  const env = { COPILOT_AGENT_SESSION_ID: "srv-7" }
  const starts = []
  const callTool = withStartupBoot({
    callTool: async () => ({ structuredContent: { ok: true } }),
    env,
    stateDir: dir,
    allowInTest: true,
    start: (options) => {
      starts.push(options)
      return startBoot({ ...options, spawn: fakeSpawn().spawn })
    },
    waitMs: 0,
    pause: noWait,
  })
  const first = await callTool(call("desk_status"))
  assert.ok(starts[0].script.endsWith(path.join("mcp", "scripts", "session-boot.js")))
  assert.equal(first.structuredContent.ok, true)
  assert.equal(first.content.length, 1, "the boot's note is appended to a reply that had no content list")
  const second = await callTool(call("desk_status"))
  assert.equal(second.content, undefined, "a later reply, with the boot still running, is untouched")
  assert.equal(starts.length, 1)
})

test("the one-task boot is the plain-text boot for that task, says so when it was not checked in time, and gives nothing when it cannot run", async () => {
  const { env } = deskFixture("task-boot")
  const text = await defaultTaskBoot({ env, track: "ops", slug: "ship" })
  assert.match(text, /^Desk boot, named task only/u)
  assert.match(await defaultTaskBoot({ env, track: "ops", slug: "ship", waitMs: 20, bootFn: () => new Promise(() => {}) }), /^Push route and repos for ops\/ship were not checked in time; run gh auth status before you push\.$/u)
  assert.equal(await defaultTaskBoot({ env: null, track: "ops", slug: "ship" }), "")
})

test("Claude Code gives every child agent the rules about a shared computer and about sending before its first step", () => {
  const { hooks } = JSON.parse(readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8"))
  const [{ matcher, hooks: [{ command }] }] = hooks.SubagentStart
  assert.equal(matcher, undefined, "it runs for every kind of child")
  const [, script] = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"$/u.exec(command)
  const start = (extra, root = plugin) => spawnSync(process.execPath, [path.join(root, script)], { input: JSON.stringify({ hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "Explore" }), env: { ...process.env, DESK_HOOKS_CURRENT: "0", ...extra }, encoding: "utf8", timeout: 60_000 })
  assert.equal(start({ DESK_FACTORY_HEADLESS: "1" }).stdout, "", "a headless evaluator session gets nothing")
  const result = start({ DESK_FACTORY_HEADLESS: "0" })
  const partial = mkdtempSync(path.join(tmpdir(), "desk-child-start-"))
  try {
    cpSync(path.join(plugin, "hooks"), path.join(partial, "hooks"), { recursive: true })
    for (const [value, expected] of [["1", ""], ["0", result.stdout], ["", result.stdout]]) {
      assert.equal(start({ DESK_FACTORY_HEADLESS: value }, partial).stdout, expected, `without the headless rule file, "${value}" gives the same answer`)
    }
  } finally {
    removeTreeSync(partial)
  }
  assert.equal(result.status, 0, result.stderr)
  const { hookEventName, additionalContext, ...rest } = JSON.parse(result.stdout).hookSpecificOutput
  assert.deepEqual([hookEventName, rest], ["SubagentStart", {}], "it only informs")
  assert.match(additionalContext, /^Desk: Obey a person's or lead's stop\. Before a tool's message makes you or another agent stop, read `desk-problem`\./u)
  assert.match(additionalContext, /by name or pattern \(`pkill`, `killall`, `taskkill \/IM`\) stops theirs too; on a Mac an option after `pkill`'s pattern is another pattern\./u)
  assert.match(additionalContext, /use its task ID, shell ID or exact process ID/u)
  assert.match(additionalContext, /if you can't tell whose it is, leave it running/u)
  assert.match(additionalContext, /only if your brief quotes them asking for it or allowing that kind of send: another agent's yes isn't theirs\. Otherwise return the exact text/u)
  assert.match(additionalContext, /Assigned pull requests and issue comments in repositories where agents work are fine\.$/u)
  assert.ok(Buffer.byteLength(additionalContext) < 800, "every child reads this, so it stays short")
})
