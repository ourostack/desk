// index.js wiring for handshake-first admission: the state-branch option, the pre-handshake Node handoff, and the session it starts behind the front door.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { PassThrough } from "node:stream"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { main, parseArgs, resolveStartupStateBranch } from "../../../../../plugins/desk/mcp/index.js"
import { resolveAdmissionInputs } from "../../../../../plugins/desk/mcp/src/runtime/admission-worker.js"
import { recordCopilotSession } from "../../../../../plugins/desk/mcp/src/runtime/copilot-session.js"
import { mkTempRoot } from "../_temp_roots.js"
import { idleSearchEngine, startInProcess } from "./_in_process_desk.js"
import { sessionClosed } from "./_session_closed.js"
import { osEnv } from "../_os_env.js"

// Keep root resolution, the hook record, admission and protocol projection real.
// Only the worker/import scheduling boundary is held so no clock race can bless
// an obsolete no-root outcome while a fresh attempt is still in progress.
async function freshHostStatus(t, pauseAt) {
  const base = realpathSync(await mkTempRoot("fresh-host-status-"))
  t.diagnostic(`fresh host status fixture: ${base}`)
  const home = path.join(base, "home")
  const cwd = path.join(base, "plugin-cwd")
  const workspace = path.join(base, "workspace")
  for (const dir of [home, cwd, path.join(workspace, "_meta"), path.join(workspace, "_archive")]) {
    mkdirSync(dir, { recursive: true })
  }
  const env = osEnv({
    HOME: home, XDG_STATE_HOME: path.join(base, "state"), XDG_CACHE_HOME: path.join(base, "cache"),
    COPILOT_AGENT_SESSION_ID: "own-fresh-status",
  })
  const input = new PassThrough(), output = new PassThrough()
  const replies = new Map()
  let pending = "", nextId = 0
  output.on("data", (chunk) => {
    pending += chunk
    let newline
    while ((newline = pending.indexOf("\n")) >= 0) {
      const message = JSON.parse(pending.slice(0, newline))
      pending = pending.slice(newline + 1)
      if (replies.has(message.id)) {
        const reply = replies.get(message.id)
        replies.delete(message.id)
        reply(message.result)
      }
    }
  })
  const rpc = (method, params) => new Promise((resolve) => {
    const id = ++nextId
    replies.set(id, resolve)
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
  })
  const call = async (name, args = {}) => {
    const response = await rpc("tools/call", { name, arguments: args })
    assert.notEqual(response.isError, true, JSON.stringify(response))
    return JSON.parse(response.content[0].text)
  }
  let resolved, importing, releaseResolution, releaseRuntime
  const resolutionStarted = new Promise((resolve) => { resolved = resolve })
  const runtimeStarted = new Promise((resolve) => { importing = resolve })
  const resolutionGate = new Promise((resolve) => { releaseResolution = resolve })
  const runtimeGate = new Promise((resolve) => { releaseRuntime = resolve })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const handle = await main({
    argv: [], env, cwd, homeDir: home, input, output,
    stderr: { write() {} }, runtimeInspector: null,
    readinessPolicy: { semantic: "unsupported" },
    offload: async (job) => {
      assert.equal(job.kind, "resolve")
      const value = resolveAdmissionInputs(job.input)
      if (!value.rootError && pauseAt === "resolution") {
        resolved()
        await resolutionGate
      }
      return value
    },
    runtimeImporter: async () => {
      importing()
      await runtimeGate
      // Teardown releases the held import only after closing the front door.
      // No ready runtime, search engine or fabricated read result is needed.
      return {}
    },
  })
  t.after(async () => {
    input.end()
    releaseResolution()
    releaseRuntime()
    await handle.closed
  })
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } })
  await rpc("tools/list", {})
  await handle.admission.idle()
  assert.equal(handle.admission.snapshot().code, "no_desk_root")
  return {
    handle, workspace, call,
    publish() {
      assert.equal(recordCopilotSession({
        sessionId: env.COPILOT_AGENT_SESSION_ID, folder: workspace, source: "new", env,
      }), true)
    },
    async retry() {
      // Drive the normal first backoff, not a manual boot or gated search.
      t.mock.timers.tick(1000)
      if (pauseAt === "resolution") await resolutionStarted
      if (pauseAt === "runtime") await runtimeStarted
      if (pauseAt === null) await handle.admission.idle()
    },
  }
}

test("the server re-admits as soon as the Copilot session record appears, without waiting for the retry backoff", async (t) => {
  const f = await freshHostStatus(t, null)
  const settle = async (ms) => {
    const end = Date.now() + ms
    while (Date.now() < end) await new Promise((resolve) => setImmediate(resolve))
  }
  // The watch's first check (no record yet) reads the disk; let it finish and schedule the next one.
  await settle(200)
  f.publish()
  // Only the record watch's 200 ms check is due; the first retry would come at 1000 ms.
  t.mock.timers.tick(200)
  const until = Date.now() + 10000
  while (f.handle.session.context.root?.root !== f.workspace && Date.now() < until) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.handle.session.context.root?.root, f.workspace)
  assert.equal(f.handle.session.context.root?.source, "host-project")
})

test("fresh own-host evidence does not project stale setup while root verification is pending", async (t) => {
  const f = await freshHostStatus(t, "resolution")
  f.publish()
  assert.equal((await f.call("desk_doctor", { format: "preview" })).runtime_state, "diagnostic")
  await f.retry()
  const status = await f.call("desk_status")
  assert.equal(status.state, "admitting", JSON.stringify(status))
  assert.equal(status.code, undefined, "compact status omits an absent failure code")
  assert.equal(status.root.path, null, "resolution is pending, not an admitted destination")
  assert.doesNotMatch(JSON.stringify(status), /first-run-bootstrap|no_desk_root|exporting DESK/u)
})

test("fresh own-host status names the resolved root while runtime import is still pending", async (t) => {
  const f = await freshHostStatus(t, "runtime")
  f.publish()
  assert.equal((await f.call("desk_doctor", { format: "preview" })).runtime_state, "diagnostic")
  await f.retry()
  assert.equal(f.handle.session.context.root.root, f.workspace)
  const status = await f.call("desk_status", { detail: true })
  assert.equal(status.state, "admitting", JSON.stringify(status))
  assert.equal(status.code, null)
  assert.equal(status.root.path, f.workspace)
  assert.equal(status.root.source, "host-project")
  assert.equal(status.admission.writes, "refused")
  assert.ok(Number.isInteger(status.admission.handshake_ms) && status.admission.handshake_ms >= 0, "the detail names when this process first answered tools/list")
  assert.doesNotMatch(JSON.stringify(status), /first-run-bootstrap|no_desk_root|exporting DESK/u)
})

test("doctor does not repeat stale no-root advice while own-host resolution is pending", async (t) => {
  const f = await freshHostStatus(t, "resolution")
  f.publish()
  await f.retry()
  const doctor = await f.call("desk_doctor")
  assert.equal(doctor.state, "admitting", JSON.stringify(doctor))
  assert.equal(doctor.code, null)
  assert.equal(doctor.admission.writes, "refused")
  assert.doesNotMatch(JSON.stringify(doctor), /first-run-bootstrap|no_desk_root|exporting DESK/u)
})

test("a fresh session with no own-host workspace still reports setup honestly", async (t) => {
  const f = await freshHostStatus(t, null)
  await f.retry()
  const status = await f.call("desk_status")
  assert.equal(status.state, "setup_required")
  assert.equal(status.code, "no_desk_root")
  assert.equal(status.root.path, null)
  assert.equal(status.write_scope.mode, null)
  assert.match(JSON.stringify(status), /first-run-bootstrap/u)
})

test("--state-branch is parsed, and the activation config's desk.state_branch is the fallback", async () => {
  assert.equal(parseArgs(["--state-branch", "main"]).stateBranch, "main")
  assert.equal(parseArgs(["--state-branch"]).stateBranch, undefined)
  const root = await mkTempRoot("desk-state-branch-config-")
  const withBranch = path.join(root, "with.json")
  const without = path.join(root, "without.json")
  writeFileSync(withBranch, JSON.stringify({ schema_version: 1, desk: { root, state_branch: "trunk" } }))
  writeFileSync(without, JSON.stringify({ schema_version: 1, desk: { root } }))
  assert.equal(resolveStartupStateBranch({ args: { stateBranch: "main", activationConfig: withBranch }, env: {} }), "main")
  assert.equal(resolveStartupStateBranch({ args: { activationConfig: withBranch }, env: {} }), "trunk")
  assert.equal(resolveStartupStateBranch({ args: { activationConfig: without }, env: {} }), null)
  assert.equal(resolveStartupStateBranch({ args: {}, env: {} }), null)
  const previous = process.env.DESK_ACTIVATION_CONFIG
  process.env.DESK_ACTIVATION_CONFIG = withBranch
  try {
    assert.equal(resolveStartupStateBranch(), "trunk", "the defaults read the live environment")
  } finally {
    if (previous === undefined) delete process.env.DESK_ACTIVATION_CONFIG
    else process.env.DESK_ACTIVATION_CONFIG = previous
  }
})

test("an unsupported Node target is handed off before the handshake even when the activation config is broken", async () => {
  const root = await mkTempRoot("desk-preflight-broken-config-")
  const configPath = path.join(root, "broken.json")
  writeFileSync(configPath, "{not json")
  let diagnostic
  await main({
    argv: ["--activation-config", configPath],
    env: {},
    cwd: root,
    homeDir: root,
    runtimeImporter: async () => assert.fail("no runtime import before a compatible Node"),
    runtimeInspector: () => ({ ok: false, reason: "unsupported_target", runtime: { current_target: { id: "x" }, shipped_targets: [] } }),
    nodeCandidateDiscoverer: () => [],
    nodeSelector: () => ({ mode: "diagnostic", reason: "no_compatible_node", paths_checked: [] }),
    diagnosticServerStarter: (options) => { diagnostic = options.diagnostic },
  })
  assert.equal(diagnostic.reason, "no_compatible_node")
  assert.equal(diagnostic.runtime.runtime_cache_path, null)
})

test("main answers the handshake, starts admission on its own without a client, and exits cleanly when input closes", async () => {
  const root = await mkTempRoot("desk-main-kickoff-")
  const input = new PassThrough()
  const output = new PassThrough()
  let closed = false
  const handle = await main({
    argv: ["--root", root],
    env: {},
    cwd: root,
    homeDir: root,
    stateHome: path.join(root, "state"),
    input,
    output,
    stderr: { write() { return true } },
    admissionKickoffMs: 5,
    runtimeInspector: null,
    runtimeImporter: async () => ({ createSearchEngine: () => idleSearchEngine() }),
    onClosed: () => { closed = true },
  })
  // The first tools/list starts admission; the kickoff timer that follows finds it already started.
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const deadline = Date.now() + 5000
  while (handle.admission.snapshot().state === "admitting" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(handle.admission.snapshot().state, "ready")
  input.end()
  await handle.closed
  assert.equal(closed, true)
})

test("the default stateHome follows HOME and XDG_STATE_HOME", async () => {
  const root = await mkTempRoot("desk-main-default-state-")
  const input = new PassThrough()
  const handle = await main({
    argv: ["--root", path.join(root, "missing")],
    env: osEnv({ HOME: root, USERPROFILE: root, XDG_STATE_HOME: path.join(root, "xdg-state") }),
    cwd: root,
    input,
    output: new PassThrough(),
    stderr: { write() { return true } },
    admissionKickoffMs: 0,
    runtimeInspector: null,
    runtimeImporter: async () => assert.fail("not reached"),
  })
  const deadline = Date.now() + 5000
  while (handle.admission.snapshot().state === "admitting" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(handle.admission.snapshot().state, "degraded:root_unavailable")
  input.end()
  await handle.closed
  const { existsSync } = await import("node:fs")
  assert.equal(existsSync(path.join(root, "xdg-state", "ouroboros-skills", "desk", "last-start.json")), true)
})

test("input close waits for the search engine to finish closing before the entrypoint exits", { timeout: 10000 }, async (t) => {
  const root = await mkTempRoot("desk-main-close-search-")
  const input = new PassThrough()
  let release
  let started
  let exited = false
  const closing = new Promise((resolve) => { release = resolve })
  const closeStarted = new Promise((resolve) => { started = resolve })
  const handle = await main({
    argv: ["--root", root], env: {}, cwd: root, homeDir: root, stateHome: path.join(root, "state"),
    input, output: new PassThrough(), stderr: { write() { return true } },
    admissionKickoffMs: 0, runtimeInspector: null,
    readinessPolicy: { semantic: "unsupported" },
    runtimeImporter: async () => ({
      createSearchEngine: () => idleSearchEngine({ async close() { started(); await closing } }),
    }),
    onClosed: () => { exited = true },
  })
  t.after(async () => { release(); input.end(); await handle.closed })
  const deadline = Date.now() + 5000
  while (handle.admission.snapshot().state === "admitting" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(handle.admission.snapshot().state, "ready")
  input.end()
  await closeStarted
  assert.equal(exited, false, "a search engine can still own fixture files while its close is pending")
  release()
  await handle.closed
  assert.equal(exited, true)
})

async function pendingSearchClose(t, options = {}) {
  const root = await mkTempRoot("desk-main-close-wait-")
  const input = new PassThrough()
  const messages = []
  const exits = []
  let release
  let started
  const closing = new Promise((resolve) => { release = resolve })
  const closeStarted = new Promise((resolve) => { started = resolve })
  const handle = await main({
    argv: ["--root", root], env: {}, cwd: root, homeDir: root, stateHome: path.join(root, "state"),
    input, output: new PassThrough(), stderr: { write(text) { messages.push(text); return true } },
    admissionKickoffMs: 0, runtimeInspector: null,
    readinessPolicy: { semantic: "unsupported" },
    runtimeImporter: async () => ({
      createSearchEngine: () => idleSearchEngine({ async close() { started(); await closing } }),
    }),
    onClosed: (code = 0) => { exits.push(code) },
    ...options,
  })
  t.after(async () => { release(); input.end(); await handle.closed })
  const deadline = Date.now() + 5000
  while (handle.admission.snapshot().state === "admitting" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(handle.admission.snapshot().state, "ready")
  return { handle, input, release, closeStarted, messages, exits }
}

test("a stalled search engine close ends at the shutdown deadline with a reported failure", { timeout: 10000 }, async (t) => {
  const closing = await pendingSearchClose(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  closing.input.end()
  await closing.closeStarted
  t.mock.timers.tick(2999)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(closing.exits, [], "shutdown still waits before its deadline")
  t.mock.timers.tick(1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual([...closing.exits], [1], "an incomplete shutdown must not look like a clean exit")
  assert.match(closing.messages.join(""), /shutdown.*timed out.*3000/u)
  await closing.handle.closed
  closing.release()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(closing.exits, [1], "a late search engine close must not trigger a second exit")
})

test("a search engine that closes before the deadline exits cleanly without retaining its timer", { timeout: 10000 }, async (t) => {
  const closing = await pendingSearchClose(t)
  const timeoutCount = () => process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length
  const before = timeoutCount()
  closing.input.end()
  await closing.closeStarted
  closing.release()
  await closing.handle.closed
  assert.deepEqual(closing.exits, [0])
  assert.equal(timeoutCount(), before, "normal shutdown must release its referenced deadline timer")
  assert.doesNotMatch(closing.messages.join(""), /shutdown.*timed out/u)
})

// A session whose real desk_status call is still reading when its input closes, until `release()`.
async function closingDuringStatus() {
  const { callTool, waitForStatusInspection } = await import("../../../../../plugins/desk/mcp/src/server.js")
  const root = await mkTempRoot("desk-close-during-status-")
  const reading = Promise.withResolvers()
  const released = Promise.withResolvers()
  const desk = await startInProcess({
    argv: ["--root", root],
    readinessPolicy: { semantic: "unsupported" },
    runtimeInspector: null,
    runtimeImporter: async () => ({
      waitForStatusInspection,
      createSearchEngine: () => idleSearchEngine(),
      callTool: (request) => callTool({
        ...request,
        statusContext: {
          ...request.statusContext,
          search: { searchStatus: async () => { reading.resolve(); await released.promise; return { state: "idle" } } },
        },
      }),
    }),
  })
  await desk.settled()
  await desk.call("desk_status", { detail: true })
  await reading.promise
  await desk.client.close()
  return { ...desk, release: released.resolve }
}

test("a test session closes once a desk_status call slower than the close wait has settled (#4320)", async () => {
  const { handle, release } = await closingDuringStatus()
  await assert.rejects(handle.closed, { code: "status_call_not_settled" })
  const closed = sessionClosed(handle)
  release()
  await closed
})

test("a desk_status call that never settles still ends a session's close at the 1500 ms limit (#4320)", async () => {
  const { handle, release } = await closingDuringStatus()
  let retries = 0
  const session = { dispose: () => { retries += 1; return handle.session.dispose() } }
  await assert.rejects(handle.closed, { code: "status_call_not_settled", message: /within 1500 ms/u })
  await assert.rejects(sessionClosed({ closed: handle.closed, session }, { deadlineMs: 1000 }), { code: "status_call_not_settled" })
  assert.equal(retries, 1, "the wait for a slow call is bounded")
  release()
  await handle.session.dispose()
})

test("a session that fails to close for any other reason fails its test at once (#4320)", async () => {
  const error = Object.assign(new Error("reader did not exit"), { code: "status_reader_not_exited" })
  const session = { dispose: () => assert.fail("only an unsettled desk_status call is waited for again") }
  await assert.rejects(sessionClosed({ closed: Promise.reject(error), session }), error)
})

test("closing a session again fails at once on a different error, and within its deadline if it never returns (#4320)", async () => {
  const unsettled = () => Promise.reject(Object.assign(new Error("still reading"), { code: "status_call_not_settled" }))
  const error = Object.assign(new Error("reader did not exit"), { code: "status_reader_not_exited" })
  let retries = 0
  await assert.rejects(sessionClosed({ closed: unsettled(), session: { dispose: async () => { retries += 1; throw error } } }), error)
  assert.equal(retries, 1)
  await assert.rejects(sessionClosed({ closed: unsettled(), session: { dispose: () => new Promise(() => {}) } }, { deadlineMs: 20 }), { code: "status_call_not_settled", message: /still reading; still unsettled after 20 ms more/u })
  await assert.rejects(sessionClosed({ session: { dispose: unsettled } }, { deadlineMs: 20 }), { code: "status_call_not_settled", message: /still unsettled after 20 ms more/u })
})

test("crash handlers keep recording errors during the search engine close wait", { timeout: 10000 }, async (t) => {
  const previous = new Set(process.listeners("uncaughtException"))
  const previousRejections = new Set(process.listeners("unhandledRejection"))
  const closing = await pendingSearchClose(t, { crashHandlers: true })
  const handler = process.listeners("uncaughtException").find((listener) => !previous.has(listener))
  const rejection = process.listeners("unhandledRejection").find((listener) => !previousRejections.has(listener))
  assert.equal(typeof handler, "function")
  assert.equal(typeof rejection, "function")
  closing.input.end()
  await closing.closeStarted
  assert.ok(process.listeners("uncaughtException").includes(handler), "the close wait must retain its crash handler")
  assert.ok(process.listeners("unhandledRejection").includes(rejection), "the close wait must retain its rejection handler")
  handler(new Error("error during search engine close"))
  rejection("rejection during search engine close")
  assert.deepEqual(closing.handle.session.context.exceptions.slice(-2).map(({ kind, message }) => ({ kind, message })), [
    { kind: "uncaught_exception", message: "error during search engine close" },
    { kind: "unhandled_rejection", message: "rejection during search engine close" },
  ])
  assert.doesNotMatch(closing.messages.join(""), /Desk keeps serving and re-admits/u, "a disposed session must not promise re-admission")
  closing.release()
  await closing.handle.closed
  assert.equal(process.listeners("uncaughtException").includes(handler), false, "the handler is removed after shutdown")
  assert.equal(process.listeners("unhandledRejection").includes(rejection), false, "the rejection handler is removed after shutdown")
})

test("with the real runtime inspector and importer, main restores the runtime after the handshake and serves reads", {
  skip: process.versions.modules === "127" ? false : "this platform's committed runtime pack is for Node ABI 127",
}, async () => {
  const root = await mkTempRoot("desk-main-real-runtime-")
  const desk = path.join(root, "desk")
  const { mkdirSync } = await import("node:fs")
  mkdirSync(desk)
  writeFileSync(path.join(desk, "task.md"), "# Harbor\n\nThe lighthouse keeper logs ferries.\n")
  const { startInProcess } = await import("./_in_process_desk.js")
  const { importRuntimeServer, inspectRuntimeDependencyPack } = await import("../../../../../plugins/desk/mcp/src/runtime/bootstrap.js")
  const session = await startInProcess({
    argv: ["--root", desk],
    // The real runtime and inspector.
    runtimeImporter: importRuntimeServer,
    runtimeInspector: inspectRuntimeDependencyPack,
    env: { DESK_RUNTIME_CACHE_DIR: path.join(root, "runtime-cache"), HOME: root },
    cwd: root,
    homeDir: root,
    readinessPolicy: { semantic: "unsupported" },
  })
  try {
    // Wait for background convergence too, so nothing is still writing the index when the fixture is removed.
    const ready = await session.statusUntil((payload) => payload.state === "ready" && payload.search?.state === "exact_words_only", { deadlineMs: 60000 })
    assert.equal(ready.status, "ok")
    const search = await session.call("desk_search", { query: "lighthouse" })
    assert.equal(search.isError, false)
    assert.match(JSON.stringify(search.payload), /task\.md/u)
  } finally {
    await session.close()
  }
})

test("desk_status reports search from the session's engine when the runtime status detail misses its budget", {
  skip: process.versions.modules === "127" ? false : "this platform's committed runtime pack is for Node ABI 127",
}, async () => {
  const root = await mkTempRoot("desk-status-search-")
  const desk = path.join(root, "desk")
  const { mkdirSync } = await import("node:fs")
  mkdirSync(desk)
  writeFileSync(path.join(desk, "task.md"), "# Harbor\n\nThe lighthouse keeper logs ferries.\n")
  const { startInProcess } = await import("./_in_process_desk.js")
  const { importRuntimeServer, inspectRuntimeDependencyPack } = await import("../../../../../plugins/desk/mcp/src/runtime/bootstrap.js")
  const session = await startInProcess({
    argv: ["--root", desk],
    // The real runtime, except that its full status never answers, as on a large desk where it outlasts every call's budget.
    runtimeImporter: async (given) => {
      const runtime = await importRuntimeServer(given)
      return {
        ...runtime,
        callTool: (request) => request.name === "desk_status"
          ? new Promise((resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }))
          : runtime.callTool(request),
      }
    },
    runtimeInspector: inspectRuntimeDependencyPack,
    env: { DESK_RUNTIME_CACHE_DIR: path.join(root, "runtime-cache"), HOME: root },
    cwd: root,
    homeDir: root,
    readinessPolicy: { semantic: "unsupported" },
  })
  try {
    const deadline = Date.now() + 60000
    let compact
    for (;;) {
      compact = (await session.call("desk_status", {})).payload
      if (compact.state === "ready" && compact.detail_pending === true && compact.search !== "not_checked") break
      assert.ok(Date.now() < deadline, `desk_status never reported search; last: ${JSON.stringify(compact)}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(compact.search, "Meaning-based search is off for this desk; exact-word search is ready.")
  } finally {
    await session.close()
  }
})

test("the entrypoint gives main an onClosed that exits when the host closes stdin", async () => {
  const { runIfEntrypoint } = await import("../../../../../plugins/desk/mcp/index.js")
  const { pathToFileURL } = await import("node:url")
  const indexPath = fileURLToPath(new URL("../../../../../plugins/desk/mcp/index.js", import.meta.url))
  const exits = []
  let options
  await runIfEntrypoint({
    argv: ["node", indexPath],
    moduleUrl: pathToFileURL(indexPath).href,
    exit: (code) => exits.push(code),
    launch: async (given) => { options = given },
  })
  options.onClosed()
  assert.deepEqual(exits, [0])
  options.onClosed(1)
  assert.deepEqual(exits, [0, 1], "the CLI must preserve an incomplete-shutdown failure code")
})

test("--degraded: integrity codes refuse, read-only codes keep reads, and a crew-state code with --state-branch hands over to Desk", async () => {
  const { launcherMode, parseArgs } = await import("../../../../../plugins/desk/mcp/index.js")
  assert.equal(launcherMode({}), null)
  assert.deepEqual(parseArgs(["--degraded", "snapshot_missing", "--degraded-reason", "no snapshot"]), { root: null, person: null, degraded: "snapshot_missing", degradedReason: "no snapshot" })
  assert.deepEqual(launcherMode(parseArgs(["--degraded", "snapshot_missing", "--degraded-reason", "no snapshot"])), { code: "snapshot_missing", reason: "no snapshot", mode: "refuse", blocksWrites: true })
  assert.deepEqual(launcherMode({ degraded: "Bad Code!" }), { code: "launcher_refused", reason: "the launcher reported launcher_refused", mode: "refuse", blocksWrites: true })
  assert.deepEqual(launcherMode({ degraded: "identity_not_emu" }), { code: "identity_not_emu", reason: "the launcher reported identity_not_emu", mode: "read_only", blocksWrites: true })
  assert.deepEqual(launcherMode({ degraded: "crew_state_not_main", stateBranch: "main" }), { code: "crew_state_not_main", reason: "the launcher reported crew_state_not_main", mode: "read_only", blocksWrites: false })
  assert.equal(launcherMode({ degraded: "repository_mismatch", stateBranch: "main" }).blocksWrites, true, "only crew-state codes are handed to the state-branch check")
})

test("--degraded takes precedence over --onboarding", async () => {
  const { startInProcess } = await import("./_in_process_desk.js")
  const desk = await startInProcess({ argv: ["--onboarding", "crew:join-crew", "--degraded", "registry_malformed"], runtimeImporter: async () => assert.fail("no runtime in refuse mode") })
  try {
    assert.equal((await desk.statusUntil((payload) => payload.state !== "admitting")).state, "degraded:registry_malformed")
  } finally {
    await desk.close()
  }
})

test("crash handlers hand uncaught errors and rejections to the session, and are removed on close", async () => {
  const { installCrashHandlers } = await import("../../../../../plugins/desk/mcp/index.js")
  const { EventEmitter } = await import("node:events")
  const target = new EventEmitter()
  const recorded = []
  const writes = []
  const remove = installCrashHandlers({ session: { recordException: (kind, error) => recorded.push([kind, error]) }, stderr: { write: (text) => writes.push(text) }, target })
  target.emit("uncaughtException", new Error("boom"))
  target.emit("unhandledRejection", "rejected")
  assert.deepEqual(recorded.map(([kind]) => kind), ["uncaught_exception", "unhandled_rejection"])
  assert.match(writes.join(""), /crash handlers installed/u)
  remove()
  assert.equal(target.listenerCount("uncaughtException"), 0)
  assert.equal(target.listenerCount("unhandledRejection"), 0)
  const input = new PassThrough()
  const root = await mkTempRoot("desk-main-crash-handlers-")
  const handle = await main({
    argv: ["--root", root], env: {}, cwd: root, homeDir: root, stateHome: path.join(root, "state"),
    input, output: new PassThrough(), stderr: { write() { return true } }, admissionKickoffMs: 0,
    runtimeInspector: null, runtimeImporter: async () => ({ createSearchEngine: () => idleSearchEngine() }),
    crashHandlers: true,
  })
  const before = process.listenerCount("uncaughtException")
  input.end()
  await handle.closed
  assert.equal(process.listenerCount("uncaughtException"), before - 1, "closing removes the handler main installed")
})

test("the shipped importer runs inspection and restore through the admission job, and each failure names its state", async () => {
  const { importPreparedRuntime } = await import("../../../../../plugins/desk/mcp/index.js")
  const { importRuntimeServer, inspectRuntimeDependencyPack } = await import("../../../../../plugins/desk/mcp/src/runtime/bootstrap.js")
  const { admitInProcess } = await import("./_in_process_desk.js")
  const root = await mkTempRoot("desk-main-worker-runtime-")
  const jobs = []
  const admitWith = (reply, extra = {}) => admitInProcess({
    argv: ["--root", root], env: {}, cwd: root, homeDir: root,
    runtimeImporter: importRuntimeServer,
    runtimeInspector: inspectRuntimeDependencyPack,
    offload: async (job) => {
      jobs.push(job.kind)
      if (job.kind === "resolve") return (await import("../../../../../plugins/desk/mcp/src/runtime/admission-worker.js")).runAdmissionJob(job)
      assert.equal(job.input.inspect, extra.inspect ?? true)
      return reply
    },
    ...extra,
  })
  assert.equal((await admitWith({ inspectionError: { message: "x" } })).snapshot.diagnostic.reason, "runtime_inspection_failed")
  assert.equal((await admitWith({ inspection: { ok: false, reason: "missing_pack", runtime: {} } })).snapshot.diagnostic.reason, "missing_pack")
  const restoreFailed = await admitWith({ inspection: { ok: true, runtime: {} }, restoreError: { message: "disk full" } })
  assert.equal(restoreFailed.snapshot.diagnostic.reason, "runtime_restore_failed")
  assert.equal(restoreFailed.snapshot.diagnostic.restore_error, "disk full")
  const named = await admitWith({ inspection: { ok: true, runtime: {} }, restoreError: { message: "disk full", wrong_cache_file: { path: "/cache/a.json", problem: "is empty", delete_to_repair: false } } })
  assert.match(named.snapshot.diagnostic.fix, /^\/cache\/a\.json is empty/u)
  const offloadRejected = await admitInProcess({
    argv: ["--root", root], env: {}, cwd: root, homeDir: root,
    runtimeImporter: importRuntimeServer,
    runtimeInspector: null,
    offload: async (job) => {
      if (job.kind === "resolve") return (await import("../../../../../plugins/desk/mcp/src/runtime/admission-worker.js")).runAdmissionJob(job)
      throw new Error("worker failed")
    },
  })
  assert.equal(offloadRejected.snapshot.diagnostic.reason, "runtime_restore_failed")
  assert.equal(offloadRejected.snapshot.diagnostic.restore_error, "worker failed")
  // The import failed on a cache whose marker is gone, so the message names the marker.
  const importCache = path.join(root, "import-cache")
  mkdirSync(path.join(importCache, "node_modules"), { recursive: true })
  const importFailed = await admitWith({ inspection: null, prepared: { sourceMirrorPath: path.join(root, "no-mirror"), packDir: root, runtimeCacheDir: importCache } }, { runtimeInspector: null, inspect: false })
  assert.equal(importFailed.snapshot.diagnostic.reason, "runtime_restore_failed")
  assert.ok(importFailed.snapshot.diagnostic.fix.startsWith(path.join(importCache, ".desk-runtime-cache.json")))
  assert.ok(jobs.includes("runtime"))

  const loaded = await importPreparedRuntime({
    mcpRoot: "/plugin/mcp",
    prepared: { sourceMirrorPath: "/mirror", runtimeCacheDir: "/cache", target: "t", packDir: "/pack" },
    load: async (url) => {
      assert.match(url, /\/mirror\/src\/server\.js$/u)
      return { marker: 1 }
    },
  })
  assert.equal(loaded.marker, 1)
  assert.deepEqual(loaded._deskRuntime, { plugin_root: path.resolve("/plugin"), runtime_cache_dir: "/cache", source_mirror_path: "/mirror", target: "t", pack_dir: "/pack", loaded_from_source_mirror: true })
  const versionedPlugin = path.join(root, "versioned-plugin")
  mkdirSync(path.join(versionedPlugin, "mcp"), { recursive: true })
  writeFileSync(path.join(versionedPlugin, "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.1198" }))
  const versioned = await importPreparedRuntime({
    mcpRoot: path.join(versionedPlugin, "mcp"),
    prepared: { sourceMirrorPath: "/mirror", runtimeCacheDir: "/cache", target: "t", packDir: "/pack" },
    load: async () => ({}),
  })
  assert.equal(versioned._deskRuntime.plugin_version, "3.2.1198")
  assert.equal((await importPreparedRuntime({ mcpRoot: "/p/mcp", prepared: { sourceMirrorPath: "/m" }, load: async () => ({}) }))._deskRuntime.loaded_from_source_mirror, true)
})
