import { test } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { fork, spawnSync } from "node:child_process"
import { PassThrough } from "node:stream"
import { pathToFileURL } from "node:url"
import * as path from "node:path"
import { main } from "../../../../../plugins/desk/mcp/index.js"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"
import { createResolveRunner, runInWorker } from "../../../../../plugins/desk/mcp/src/runtime/admission-worker.js"
import { copilotSessionFile, recordCopilotSession } from "../../../../../plugins/desk/mcp/src/runtime/copilot-session.js"
import { lastStartRootKey } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { mkTempRoot } from "../_temp_roots.js"
import { createStatusDiagnostics, finishStatusFixture } from "./_status_diagnostics.js"
import { sessionClosed } from "./_session_closed.js"

let sequence = 0
const update = { track: "work", slug: "one", status: "processing" }
const text = "---\nname: One\nstatus: drafting\n---\n\n# One\n"
const payload = (result) => JSON.parse(result.content[0].text)
// A tool call on a loaded hosted Windows runner has taken longer than 15 s; a real hang still fails at this bound, and the file has its own 30-minute limit.
const RPC_DEADLINE_MS = 60000
const assertWritten = (result) => assert.notEqual(result.isError, true, JSON.stringify(result))
// A search engine may legitimately be started again for B (a failed start retries), so the starts are A once,
// then only B: never A again after the session moved to B.
const assertAThenOnlyB = (f, message) => {
  assert.equal(f.connectedRoots[0], f.a, message)
  assert.ok(f.connectedRoots.length > 1, message)
  assert.ok(f.connectedRoots.slice(1).every((root) => root === f.b), `${message}: ${JSON.stringify(f.connectedRoots)}`)
}
function git(root, ...args) {
  // Fixture setup only: a git process on a loaded Windows runner can take well over 5 s (#614).
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 60_000 })
  assert.equal(result.status, 0, `git ${args.join(" ")} (error: ${result.error?.code ?? "none"}, signal: ${result.signal ?? "none"}): ${result.stderr}`)
  return result.stdout.trim()
}
function desk(root, person = null) {
  const prefix = person === null ? root : path.join(root, "desks", person)
  mkdirSync(path.join(root, "_meta"), { recursive: true })
  mkdirSync(path.join(root, person === null ? "_archive" : "desks"), { recursive: true })
  mkdirSync(path.join(prefix, "work", "one"), { recursive: true })
  writeFileSync(path.join(prefix, "work", "one", "task.md"), text)
  git(root, "init", "-b", "main")
  git(root, "config", "user.name", "Fixture")
  git(root, "config", "user.email", "fixture@example.invalid")
  git(root, "add", ".")
  git(root, "commit", "-m", "fixture")
  return root
}
function binding(file, root, extra = {}) {
  writeFileSync(file, JSON.stringify({
    schema_version: 1, desk: { root, state_branch: "main" },
    desk_runtime: { semantic: "unsupported", ...extra },
  }))
}

async function fixture(t, { explicit = false, person = null, capturedFolder = false, sessionRoot = false } = {}) {
  const diagnostics = createStatusDiagnostics({ enabled: process.env.DESK_STATUS_DIAGNOSTICS === "1" })
  const base = await mkTempRoot("late-workspace-")
  const home = path.join(base, "home")
  const a = desk(path.join(home, "desk"), person)
  const b = desk(path.join(base, "b"), person)
  const cwd = capturedFolder ? a : path.join(base, "code")
  // The folder Copilot records for the session. A captured launch folder is the server's working folder only; the host's own project folder is elsewhere and is not a desk, because a recorded folder that is a desk outranks a saved association.
  const recordedFolder = path.join(base, "code")
  mkdirSync(recordedFolder)
  const env = {
    ...process.env, HOME: home, XDG_STATE_HOME: path.join(base, "state"),
    XDG_CACHE_HOME: path.join(base, "cache"), XDG_CONFIG_HOME: path.join(base, "config"),
    XDG_DATA_HOME: path.join(base, "data"), XDG_RUNTIME_DIR: path.join(base, "runtime"),
    COPILOT_AGENT_SESSION_ID: `late-${process.pid}-${++sequence}`,
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  }
  delete env.DESK
  delete env.DESK_ACTIVATION_CONFIG
  delete env.CLAUDE_PLUGIN_DATA
  delete env.CLAUDE_PROJECT_DIR
  const input = new PassThrough()
  const statusWireIds = diagnostics.enabled ? [] : null
  if (diagnostics.enabled) input.on("data", (chunk) => {
    const request = JSON.parse(chunk.toString())
    if (request.method === "tools/call" && request.params?.name === "desk_status" && statusWireIds.length < 128) statusWireIds.push(request.id)
  })
  const output = new PassThrough()
  const waiting = new Map()
  let pending = ""
  let id = 0
  output.on("data", (chunk) => {
    pending += chunk
    let newline
    while ((newline = pending.indexOf("\n")) >= 0) {
      const response = JSON.parse(pending.slice(0, newline))
      pending = pending.slice(newline + 1)
      if (response.id !== undefined) waiting.get(response.id)?.(response.result)
    }
  })
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id
    const measured = diagnostics.enabled && method === "tools/call" && params?.name === "desk_status"
    if (measured) diagnostics.start(requestId)
    const deadline = setTimeout(() => reject(new Error(`${method} did not answer`)), RPC_DEADLINE_MS)
    waiting.set(requestId, (result) => {
      clearTimeout(deadline)
      waiting.delete(requestId)
      if (measured) diagnostics.finish(requestId)
      resolve(result)
    })
    const send = () => input.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`)
    if (measured) diagnostics.run(requestId, send)
    else send()
  })
  const focuses = []
  const connectedRoots = []
  const resolutionTrace = []
  const dispatchTrace = []
  const statusTrace = []
  let hold = false
  let held = null
  let retainPastHook = false
  let pastHook = null
  // The session's real search engine, recorded so the test can tell which desk each admission started it for.
  // Disable live model downloads on fallback desks too (`binding()` already disables them for bound desks).
  const createSearchEngine = (options) => {
    const engine = server.createSearchEngine({ ...options, semantic: "unsupported" })
    connectedRoots.push(options.deskRoot)
    return engine
  }
  const resolveRunner = createResolveRunner()
  const handle = await main({
    argv: [...(explicit ? ["--root", a] : []), ...(sessionRoot ? ["--host-session-root", a] : []), ...(person ? ["--person", person] : [])],
    env, cwd, homeDir: home, input, output,
    stderr: { write() {} }, admissionKickoffMs: 0,
    stateHome: path.join(base, "session-state"),
    offload: async (job, options) => {
      const value = job.kind === "resolve" ? await resolveRunner.run(job) : await runInWorker(job, options)
      if (job.kind === "resolve") {
        resolutionTrace.push({ root: value.root?.root, source: value.root?.source, at: new Date().toISOString() })
        if (hold) {
          hold = false
          await new Promise((resolve) => { held = resolve })
        }
        if (retainPastHook) {
          retainPastHook = false
          await new Promise((resolve) => { pastHook = resolve })
        }
      }
      return value
    }, runtimeInspector: null,
    runtimeImporter: async () => ({
      ...server, createSearchEngine,
      callTool: async (options) => {
        dispatchTrace.push({ name: options.name, root: options.deskRoot, person: options.person })
        focuses.push(options.statusContext.focus)
        return diagnostics.enabled && options.name === "desk_status"
          ? diagnostics.stage("runtime_detail", () => server.callTool({
            ...options, statusContext: { ...options.statusContext, statusStages: (name, operation) => diagnostics.stage(name, operation) },
          }))
          : server.callTool(options)
      },
    }),
  })
  if (diagnostics.enabled) {
    const callTool = handle.session.callTool
    handle.session.callTool = (request) => request.name === "desk_status"
      ? diagnostics.stage("session_dispatch", () => callTool(request))
      : callTool(request)
  }
  t.after(() => finishStatusFixture({
    // An idle wait joins only the current attempt; shutdown stops queued work too.
    close: async () => {
      try {
        input.end()
        await sessionClosed(handle)
        assert.equal(handle.admission.running, false)
      } finally {
        resolveRunner.close()
      }
    },
    publish: diagnostics.enabled ? () => {
      const line = JSON.stringify({ scenario: t.name, ...diagnostics.snapshot() })
      if (process.env.DESK_STATUS_DIAGNOSTICS_OUTPUT) appendFileSync(process.env.DESK_STATUS_DIAGNOSTICS_OUTPUT, `${line}\n`)
      else t.diagnostic(line)
    } : null,
  }))
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "late-context-fixture", version: "1" } })
  await rpc("tools/list", {})
  await handle.admission.idle({ waitMs: 15000 })
  assert.equal(handle.admission.snapshot().state, "ready", JSON.stringify(handle.admission.snapshot()))
  const call = (name, args = {}) => rpc("tools/call", { name, arguments: args })
  const config = path.join(base, "binding.json")
  const associate = (root, extra, folder = recordedFolder) => {
    binding(config, root, extra)
    assert.equal(recordCopilotSession({
      sessionId: env.COPILOT_AGENT_SESSION_ID, folder, activationConfig: config, env,
    }), true)
  }
  const card = (root) => path.join(root, ...(person ? ["desks", person] : []), "work", "one", "task.md")
  // A status request answers from its own short budget (about 90 ms) whatever admission is doing, so a request that waited for the
  // late resolution would take as long as that resolution (hundreds of ms to seconds). The rule has the same shape as admission_conditions':
  // the median request must answer within 375 ms (half the 750 ms cap), and no single request may take 750 ms.
  // Hosted Windows runners serve an unblocked status in 100-300 ms, while a blocked one waits seconds.
  // One slow request on a shared runner is jitter: two Windows runs measured a single 215 ms and 297 ms request beside 90 ms ones, while the session was
  // re-checking its destination in its worker thread.
  const status = async () => {
    const deadline = Date.now() + 15000
    const times = []
    const budget = (elapsedMs) => JSON.stringify({
      message: "every status request retains its budget", elapsedMs, times,
      admission: handle.admission.snapshot(), phase: handle.session.context.phase,
      resolution: resolutionTrace, dispatch: dispatchTrace, statusTrace,
    })
    while (Date.now() < deadline) {
      const started = Date.now()
      const cpu = process.cpuUsage()
      let eventLoopTurnMs = null
      const turn = setTimeout(() => { eventLoopTurnMs = Date.now() - started }, 0)
      const value = payload(await call("desk_status", { detail: true }))
      const elapsedMs = Date.now() - started
      clearTimeout(turn)
      statusTrace.push({ elapsedMs, eventLoopTurnMs, cpu: process.cpuUsage(cpu),
        state: value.state, root: value.root?.path, detailFrom: value.status_detail_from,
        phase: handle.session.context.phase })
      times.push(elapsedMs)
      assert.ok(elapsedMs < 750, budget(elapsedMs))
      // A status still waiting for the runtime detail already names the admitted desk; the detail is what this waits for.
      if (value.root?.path && value.detail_pending !== true) {
        assert.ok([...times].sort((x, y) => x - y)[Math.floor(times.length / 2)] < 375, budget(elapsedMs))
        return value
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.fail("runtime status detail did not arrive")
  }
  return { a, b, base, cwd, env, handle, call, rpc, associate, config, card, connectedRoots, status, focuses, diagnostics,
    statusWireIds, resolutionTrace, dispatchTrace, holdNextResolution: async () => {
      await handle.admission.idle({ waitMs: 15000 })
      hold = true
    },
    waitHeld: async () => {
      const deadline = Date.now() + 15000
      while (!held && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
      assert.ok(held, "the real resolver reply must be retained at the concurrency seam")
    },
    releaseResolution: () => { held() },
    retainNextPastHook: () => { retainPastHook = true },
    waitPastHook: async () => {
      const deadline = Date.now() + 15000
      while (!pastHook && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
      assert.ok(pastHook, "the real resolver result must be retained after the existing hook")
    },
    releasePastHook: () => { pastHook?.() },
    isHeld: () => held !== null,
    clearHold: () => { hold = false },
  }
}

test("actual protocol reconciles ready fallback A to late saved B before mutation and clears task focus", async (t) => {
  const f = await fixture(t)
  assert.equal(payload(await f.call("task_focus", { track: "work", slug: "one" })).status, "focused")
  const aHead = git(f.a, "rev-parse", "HEAD")
  f.associate(f.b)
  const result = await f.call("task_update", update)
  assert.notEqual(result.isError, true, JSON.stringify(result))
  assert.equal(readFileSync(f.card(f.a), "utf8"), text)
  assert.equal(git(f.a, "rev-parse", "HEAD"), aHead)
  assert.match(readFileSync(f.card(f.b), "utf8"), /status: processing/u)
  assert.equal(git(f.b, "show", "--format=", "--name-only", "HEAD"), "work/one/task.md")
  assertAThenOnlyB(f, "the session connects A, then only B")
  // The session writes its start records without holding up the tool call, so B's record can land a moment after the update answers.
  const recordFile = path.join(f.base, "session-state", "last-start", `${lastStartRootKey(f.b)}.json`)
  const recordDeadline = Date.now() + 10000
  while (!(existsSync(recordFile) && JSON.parse(readFileSync(recordFile, "utf8")).state === "ready") && Date.now() < recordDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(JSON.parse(readFileSync(recordFile, "utf8")).state, "ready")
  const status = await f.status()
  assert.equal(status.root.path, f.b)
  assert.equal(f.focuses.at(-1).get(), null)
  assert.equal(status.admission.state_branch.branch, "main")
  assert.equal(status.write_scope.mode, "workspace")
})

test("an explicit A remains A when the same host record later associates B", async (t) => {
  const f = await fixture(t, { explicit: true })
  f.associate(f.b)
  assertWritten(await f.call("task_update", update))
  assert.match(readFileSync(f.card(f.a), "utf8"), /status: processing/u)
  assert.equal(readFileSync(f.card(f.b), "utf8"), text)
  assert.ok(f.connectedRoots.length > 0)
  assert.ok(f.connectedRoots.every((root) => root === f.a))
})

test("protocol shutdown retires admission with a fresh resolution queued behind a retained reply", async (t) => {
  const f = await fixture(t, { explicit: true })
  await f.holdNextResolution()
  await f.handle.admission.refresh({ force: true, waitMs: 0 })
  await f.waitHeld()
  await f.handle.admission.refresh({ fresh: true, waitMs: 0 })
  setImmediate(() => f.releaseResolution())
})

test("invalid late associations and missing binding files refuse without changing either desk", async (t) => {
  const f = await fixture(t)
  const heads = [f.a, f.b].map((root) => git(root, "rev-parse", "HEAD"))
  f.associate(path.join(f.base, "absent"))
  const refused = await f.call("task_update", update)
  assert.equal(refused.isError, true)
  assert.equal(payload(refused).code, "root_unavailable")
  assert.doesNotMatch(payload(refused).fix, /override/u)
  f.associate(f.b)
  renameSync(f.config, `${f.config}.missing`)
  const missing = await f.call("task_update", update)
  assert.equal(missing.isError, true)
  assert.equal(payload(missing).code, "activation_config_invalid")
  assert.deepEqual([f.a, f.b].map((root) => git(root, "rev-parse", "HEAD")), heads)
  assert.equal(readFileSync(f.card(f.a), "utf8"), text)
  assert.equal(readFileSync(f.card(f.b), "utf8"), text)
})

test("removed context does not redirect a bound session back to a fallback", async (t) => {
  const f = await fixture(t)
  f.associate(f.b)
  assertWritten(await f.call("task_update", update))
  const record = copilotSessionFile(path.join(f.env.XDG_STATE_HOME, "ouroboros-skills", "desk"), f.env.COPILOT_AGENT_SESSION_ID)
  renameSync(record, `${record}.removed`)
  for (let i = 0; i < 2; i += 1) {
    const result = await f.call("task_update", { ...update, status: "done" })
    assert.equal(result.isError, true)
    assert.equal(payload(result).code, "root_unavailable")
  }
  assert.equal(readFileSync(f.card(f.a), "utf8"), text)
  assert.match(readFileSync(f.card(f.b), "utf8"), /status: processing/u)
})

test("a mutation cannot join destination proof sampled before its request", async (t) => {
  const f = await fixture(t, { capturedFolder: true })
  f.associate(f.b)
  assertWritten(await f.call("task_update", update))
  await f.handle.admission.idle({ waitMs: 15000 })
  f.retainNextPastHook()
  try {
    await f.handle.admission.refresh({ force: true, waitMs: 0, revalidateOnly: true })
    await f.waitPastHook()
    assert.equal(f.handle.admission.running, true)
    let armed = false
    const arming = Promise.resolve(f.holdNextResolution()).then(() => { armed = true })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(armed, false, "arming must wait for the older admission already past the hook")
    f.releasePastHook()
    await arming
    await f.call("desk_status", { detail: true })
    await f.waitHeld()
    assert.equal(f.resolutionTrace.at(-1).root, f.b)
    assert.equal(f.resolutionTrace.at(-1).source, "activation-config")
    const record = copilotSessionFile(path.join(f.env.XDG_STATE_HOME, "ouroboros-skills", "desk"), f.env.COPILOT_AGENT_SESSION_ID)
    renameSync(record, `${record}.removed`)
    const heads = [f.a, f.b].map((root) => git(root, "rev-parse", "HEAD"))
    const mutations = f.dispatchTrace.filter((call) => call.name === "task_update").length
    const pending = f.call("task_update", update)
    // The request has reached admission before the retained stale reply arrives.
    await new Promise((resolve) => setImmediate(resolve))
    f.releaseResolution()
    const result = await pending
    assert.equal(result.isError, true, JSON.stringify({ result, resolution: f.resolutionTrace, dispatch: f.dispatchTrace }))
    assert.equal(payload(result).code, "root_unavailable")
    assert.equal(f.dispatchTrace.filter((call) => call.name === "task_update").length, mutations)
    assert.deepEqual([f.a, f.b].map((root) => git(root, "rev-parse", "HEAD")), heads)
  } finally {
    f.clearHold()
    f.releasePastHook()
    if (f.isHeld()) f.releaseResolution()
  }
})

for (const failure of ["removed", "untrusted", "unreadable"]) {
  test(`${failure} saved association cannot reselect the captured launch desk`, async (t) => {
    const f = await fixture(t, { capturedFolder: true })
    assert.equal(f.handle.session.context.root.root, f.a)
    assert.equal(f.handle.session.context.root.source, "host-project")
    f.associate(f.b)
    assertWritten(await f.call("task_update", update))
    assert.equal(f.handle.session.context.root.root, f.b)
    assert.equal(f.handle.session.context.root.source, "activation-config")
    await f.status()
    if (failure === "unreadable" && f.diagnostics.enabled) {
      const trace = f.diagnostics.snapshot()
      const requestIds = new Set(trace.requests.map((entry) => entry.requestId))
      assert.ok(trace.stages.length > 0, "measured RPC must reach the session/runtime seams")
      assert.equal(trace.stages.find(entry => entry.stage === "runtime_detail").requestId, f.statusWireIds[0],
        "the first runtime detail belongs to the actual initiating wire request")
      assert.equal(trace.stages.find(entry => entry.stage === "root_inspection").requestId, f.statusWireIds[0],
        "completed source work retains its initiating wire request, not an overlapping response")
      for (const entry of trace.stages) assert.ok(requestIds.has(entry.requestId), JSON.stringify(entry))
      for (const stage of ["session_dispatch", "runtime_detail", "root_inspection", "search_status", "active_tasks", "factory_status", "sync_status"]) {
        assert.ok(trace.stages.some((entry) => entry.stage === stage && entry.endMs !== null), `missing completed ${stage}`)
      }
    }
    // An admission that read B's association before the loss may still start B's search engine after it, so it settles first.
    await f.handle.admission.idle({ waitMs: 15000 })
    const heads = [f.a, f.b].map((root) => git(root, "rev-parse", "HEAD"))
    const cards = [f.a, f.b].map((root) => readFileSync(f.card(root), "utf8"))
    const record = copilotSessionFile(path.join(f.env.XDG_STATE_HOME, "ouroboros-skills", "desk"), f.env.COPILOT_AGENT_SESSION_ID)
    if (failure === "removed") renameSync(record, `${record}.removed`)
    else if (failure === "untrusted") writeFileSync(record, "{unreadable JSON")
    else {
      renameSync(record, `${record}.saved`)
      mkdirSync(record)
      assert.throws(() => readFileSync(record, "utf8"), "the actual record read must fail")
    }
    const connectionsWhileLost = f.connectedRoots.length
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await f.call("task_update", update)
      assert.equal(result.isError, true, JSON.stringify({
        message: "lost B association must not dispatch", result,
        resolution: f.resolutionTrace, dispatch: f.dispatchTrace,
        root: f.handle.session.context.root, phase: f.handle.session.context.phase,
      }))
      assert.equal(payload(result).code, "root_unavailable")
      assert.doesNotMatch(payload(result).fix, /override|bootstrap|rebind/u)
    }
    assert.deepEqual([f.a, f.b].map((root) => git(root, "rev-parse", "HEAD")), heads)
    assert.deepEqual([f.a, f.b].map((root) => readFileSync(f.card(root), "utf8")), cards)
    assertAThenOnlyB(f, "no A authority or search engine is acquired after losing B")
    assert.equal(f.connectedRoots.length, connectionsWhileLost, JSON.stringify({
      message: "no search engine is started while B's association is lost", connected: f.connectedRoots,
      resolution: f.resolutionTrace, dispatch: f.dispatchTrace, admission: f.handle.admission.snapshot(), phase: f.handle.session.context.phase,
    }))
    const status = payload(await f.call("desk_status", { detail: true }))
    assert.equal(status.code, "root_unavailable")
    assert.equal(status.write_scope, undefined, "no cached B ownership survives failed resolution")
    if (failure === "unreadable") renameSync(record, `${record}.unreadable-directory`)
    f.associate(f.b)
    assertWritten(await f.call("task_update", update))
    assert.equal(f.handle.session.context.root.root, f.b)
    assertAThenOnlyB(f, "re-association reconnects only B")
    assert.ok(f.connectedRoots.length > connectionsWhileLost, "B's search engine is started again after re-association")
  })
}

test("a host/session root retains precedence over a late saved association", async (t) => {
  const f = await fixture(t, { capturedFolder: true, sessionRoot: true })
  f.associate(f.b)
  assertWritten(await f.call("task_update", update))
  assert.equal(f.handle.session.context.root.root, f.a)
  assert.equal(f.handle.session.context.root.source, "host-session-root")
  assert.equal(readFileSync(f.card(f.b), "utf8"), text)
})

test("late recorded folder evidence can upgrade an initial home-folder guess", async (t) => {
  const f = await fixture(t)
  assert.equal(f.handle.session.context.root.source, "home_fallback")
  assert.equal(recordCopilotSession({
    sessionId: f.env.COPILOT_AGENT_SESSION_ID, folder: f.b, env: f.env,
  }), true)
  assertWritten(await f.call("task_update", update))
  assert.equal(f.handle.session.context.root.root, f.b)
  assert.equal(f.handle.session.context.root.source, "host-project")
  assert.equal(readFileSync(f.card(f.a), "utf8"), text)
  assert.match(readFileSync(f.card(f.b), "utf8"), /status: processing/u)
  assertAThenOnlyB(f, "the upgraded session connects A, then only B")
})

test("late person policy cannot reuse fallback workspace authority", async (t) => {
  const f = await fixture(t)
  f.associate(f.b, { write_authority: "person" })
  const result = await f.call("task_update", update)
  assert.equal(result.isError, true)
  assert.equal(payload(result).code, "authority_invalid")
  assert.equal(readFileSync(f.card(f.a), "utf8"), text)
  assert.equal(readFileSync(f.card(f.b), "utf8"), text)
})

test("a recorded session folder that is itself a desk wins even over an invalid saved association", async (t) => {
  const f = await fixture(t)
  f.associate(path.join(f.base, "missing"))
  assert.equal(recordCopilotSession({
    sessionId: f.env.COPILOT_AGENT_SESSION_ID, folder: f.b, activationConfig: f.config, env: f.env,
  }), true)
  assertWritten(await f.call("task_update", update))
  assert.equal(f.handle.session.context.root.root, f.b)
  assert.equal(f.handle.session.context.root.source, "host-project")
  assert.equal(readFileSync(f.card(f.a), "utf8"), text)
  assert.match(readFileSync(f.card(f.b), "utf8"), /status: processing/u)
})

test("a recorded session folder that is itself a desk keeps its desk when a saved association names another", async (t) => {
  const f = await fixture(t)
  assert.equal(recordCopilotSession({ sessionId: f.env.COPILOT_AGENT_SESSION_ID, folder: f.b, env: f.env }), true)
  assertWritten(await f.call("task_update", update))
  assert.equal(f.handle.session.context.root.root, f.b)
  assert.equal(f.handle.session.context.root.source, "host-project")
  f.associate(f.a, undefined, f.b)
  assertWritten(await f.call("task_update", update))
  assert.equal(f.handle.session.context.root.root, f.b)
  assert.equal(f.handle.session.context.root.source, "host-project")
  assert.equal(readFileSync(f.card(f.a), "utf8"), text)
})
