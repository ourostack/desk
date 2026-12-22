import { test } from "node:test"
import assert from "node:assert/strict"
import { fork, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamTransport } from "./_in_process_desk.js"
import { finishStatusFixture, statusProcessDiagnostic } from "./_status_diagnostics.js"
import { mkTempRoot } from "../_temp_roots.js"
import { recordCopilotSession } from "../../../../../plugins/desk/mcp/src/runtime/copilot-session.js"
import { indexDbPath } from "../../../../../plugins/desk/mcp/src/db/init.js"
import Database from "../../../../../plugins/desk/mcp/src/db/sqlite.js"
import { keeperPaths } from "../../../../../plugins/desk/mcp/src/runtime/keepers.js"
import { createWorkJournal, runWorkCommand } from "../../../../../plugins/desk/mcp/src/factory/work-journal.js"
import { reconcileWork } from "../../../../../plugins/desk/mcp/src/factory/work-reconcile.js"

const phase = "rootStatus"
for (const busyIndex of [false, true]) {
test(`actual MCP and controller processes retain 200 ms status/list/ping caps through blocked ${phase} and late destination${busyIndex ? " with a busy search index" : " with a slow, read-only card-reconcile binding"}`, async (t) => {
  const base = await mkTempRoot("status-process-")
  const home = path.join(base, "home")
  const a = path.join(home, "desk")
  const b = path.join(base, "b")
  const cwd = path.join(base, "code")
  mkdirSync(cwd)
  for (const root of [a, b]) {
    mkdirSync(path.join(root, "_meta"), { recursive: true })
    mkdirSync(path.join(root, "_archive"))
    writeFileSync(path.join(root, "task.md"), "# Current status destination\n")
    for (const args of [
      ["init", "-b", "main"], ["config", "user.name", "Fixture"],
      ["config", "user.email", "fixture@example.invalid"], ["add", "."], ["commit", "-m", "fixture"],
    ]) {
      const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
      assert.equal(result.status, 0, result.stderr)
    }
  }
  const marker = path.join(base, "sql-entered.json")
  const seam = path.join(base, "sql-seam.mjs")
  const sqliteModule = new URL("../../../../../plugins/desk/mcp/src/db/sqlite.js", import.meta.url).href
  writeFileSync(seam, `
    import { renameSync, writeFileSync } from "node:fs";
    // Written whole, by rename: a reader stopped mid-write must never leave an empty or partial marker behind.
    const record = (value) => {
      const temporary = ${JSON.stringify(marker)} + "." + process.pid;
      writeFileSync(temporary, JSON.stringify(value));
      renameSync(temporary, ${JSON.stringify(marker)});
    };
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import Database from ${JSON.stringify(sqliteModule)};
    const original = Database.prototype.prepare;
    let blocked = false;
    Database.prototype.prepare = function(...args) {
      if (!blocked && ${JSON.stringify(phase)} !== "rootStatus" && new Error().stack.includes(${JSON.stringify(phase)})) {
        blocked = true;
        record({pid: process.pid, root: this.name});
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
      }
      return original.apply(this, args);
    };
    const exists = fs.existsSync;
    fs.existsSync = function(...args) {
      if (!blocked && ${JSON.stringify(phase)} === "rootStatus" && new Error().stack.includes("rootStatus")) {
        blocked = true;
        record({pid: process.pid, root: args[0]});
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
      }
      return exists.apply(this, args);
    };
    syncBuiltinESMExports();
  `)
  const config = path.join(base, "binding.json")
  writeFileSync(config, JSON.stringify({ schema_version: 1, desk: { root: a, state_branch: "main" },
    desk_runtime: { semantic: "unsupported" } }))
  const env = { ...process.env, HOME: home, DESK_TEST_RUN_DIR: base,
    XDG_STATE_HOME: path.join(home, ".local", "state"), XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_RUNTIME_DIR: path.join(base, "runtime"),
    COPILOT_AGENT_SESSION_ID: `status-process-${process.pid}`,
  }
  const hostMarker = path.join(base, "host-returned")
  const hostCalls = path.join(base, "host-calls")
  const bare = path.join(base, "origin.git")
  let journalBefore
  let fetchBefore
  if (!busyIndex) {
    for (const [cwd, args] of [[base, ["init", "--bare", bare]], [a, ["remote", "add", "origin", "https://example.invalid/fixture/desk.git"]]]) {
      const result = spawnSync("git", args, { cwd, encoding: "utf8" })
      assert.equal(result.status, 0, result.stderr)
    }
    env.DESK_STATUS_FIXTURE_ORIGIN = bare
    env.DESK_FACTORY_HEADLESS = "1"
    env.DESK_READ_ONLY_CHILD = "1"
    const file = path.join(a, "tooling", "ship-it", "task.md")
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, "---\nstatus: processing\nupdated: '2000-01-01T00:00:00Z'\n---\n**Next step:** finish the fixture.\n")
    const card = { id: "example.invalid/fixture/desk#tooling/ship-it",
      revision: createHash("sha256").update(readFileSync(file)).digest("hex"), status: "processing", nudge: true, rest: null }
    const journal = createWorkJournal({ repo: a, card: card.id,
      spawn: (command, args, options) => runWorkCommand(command, args.map((arg) => arg === "origin" ? bare : arg), options),
    })
    assert.equal((await reconcileWork({
      ...journal, card, now: Date.now(), mode: "act",
      inspect: async () => ({ observed_at: new Date().toISOString(), card, lanes: [{
        id: "done-lane", card_revision: card.revision, phase: "done", writer: "stopped", open_work: false,
        completion: { kind: "commit", ref: "a".repeat(40) },
      }] }),
      routes: [async (operation) => ({ state: "applied", key: operation.key })],
    })).result, "awaiting_evidence")
    for (const args of [["push", "--quiet", bare, "HEAD:refs/heads/main"], ["fetch", "--quiet", bare, "main"]]) {
      const result = spawnSync("git", args, { cwd: a, encoding: "utf8" })
      assert.equal(result.status, 0, result.stderr)
    }
    fetchBefore = readFileSync(path.join(a, ".git", "FETCH_HEAD"), "utf8")
    const refs = spawnSync("git", ["--git-dir", bare, "for-each-ref", "--format=%(refname) %(objectname)"], { encoding: "utf8" })
    assert.equal(refs.status, 0, refs.stderr)
    journalBefore = refs.stdout
    env.COPILOT_HOME = path.join(home, ".copilot")
    const history = path.join(env.COPILOT_HOME, "session-state", env.COPILOT_AGENT_SESSION_ID, "events.jsonl")
    mkdirSync(path.dirname(history), { recursive: true })
    writeFileSync(history, `${JSON.stringify({ type: "tool.execution_start", data: {
      toolName: "desk-task_focus", toolCallId: "focus", arguments: { track: "tooling", slug: "ship-it" },
    } })}\n${JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "focus", success: true } })}\n`)
    const host = path.join(base, "host.mjs")
    writeFileSync(host, `
      import { appendFileSync, writeFileSync } from "node:fs";
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      const request = JSON.parse(input);
      appendFileSync(${JSON.stringify(hostCalls)}, request.method + "\\n");
      setTimeout(() => {
        console.log(JSON.stringify({protocol: request.protocol, card: request.card.id, idempotent: true, state: "observed",
          observation: {observed_at: new Date().toISOString(), card: request.card, lanes: [{
            id: "done-lane", card_revision: request.card.revision, phase: "done", writer: "stopped", open_work: false,
            last_event_at: new Date(Date.now() - 1800000).toISOString(), completion: {kind: "commit", ref: "a".repeat(40)}
          }]}}));
        writeFileSync(${JSON.stringify(hostMarker)}, "returned");
      }, 400);
    `)
    const keeper = keeperPaths({ env }).config
    mkdirSync(path.dirname(keeper), { recursive: true })
    writeFileSync(keeper, JSON.stringify({ peers: [], desks: [a], reconcile: {
      mode: "act", launch: false, restart: false, routes: [[process.execPath, host]],
    } }))
  }
  for (const name of ["DESK", "DESK_ACTIVATION_CONFIG", "CLAUDE_PLUGIN_DATA", "CLAUDE_PROJECT_DIR"]) delete env[name]
  assert.equal(recordCopilotSession({ sessionId: env.COPILOT_AGENT_SESSION_ID, folder: cwd, activationConfig: config, env }), true)
  const child = fork(fileURLToPath(new URL("./_status_process.js", import.meta.url)), [seam, marker, phase], {
    cwd, env, execArgv: [], stdio: ["pipe", "pipe", "pipe", "ipc"], windowsHide: true,
  })
  let stderr = ""
  child.stderr.on("data", (chunk) => { stderr += chunk })
  let closedReport
  let trace = null
  child.on("message", (message) => {
    if (message.type === "closed") closedReport = message
    if (message.type === "diagnostics") trace = message.trace
  })
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code) => resolve(code))
  })
  const client = new Client({ name: "status-process-test", version: "1" })
  const capMs = 200
  const statusTimes = []
  let destination = "A"
  let slowest
  let leadSeen
  t.after(() => finishStatusFixture({
    close: async () => {
      await client.close()
      child.stdin.end()
      assert.equal(await exited, 0, stderr)
      assert.deepEqual(closedReport?.children, 0, "all exact-owned status readers and controllers must close")
      assert.equal(closedReport.maxReaders, 1, "status calls must never pile up concurrent reader processes")
      t.diagnostic(JSON.stringify({ owningMcpPid: child.pid, ownedChildrenAfterClose: closedReport.children,
        inspectedPid: closedReport.inspected, maxReaders: closedReport.maxReaders, exitCode: 0 }))
    },
    publish: () => {
      t.diagnostic(JSON.stringify(statusProcessDiagnostic(slowest, trace, capMs)))
      if (process.env.DESK_STATUS_DIAGNOSTICS === "1" && process.env.DESK_STATUS_DIAGNOSTICS_OUTPUT) {
        appendFileSync(process.env.DESK_STATUS_DIAGNOSTICS_OUTPUT, `${JSON.stringify({ scenario: t.name, statusTimes, trace })}\n`)
      }
    },
  }))
  await client.connect(new StreamTransport({ toServer: child.stdin, fromServer: child.stdout }))
  const status = async () => {
    const start = performance.now()
    const response = await client.callTool({ name: "desk_status", arguments: { detail: true } })
    const sample = { call: statusTimes.length + 1, destination, wallMs: performance.now() - start, dispatch: response._meta?.dispatch }
    statusTimes.push(sample)
    if (!slowest || sample.wallMs > slowest.wallMs) slowest = sample
    assert.ok(Number.isFinite(sample.dispatch?.cpuMs), "desk_status must return its MCP process timing")
    assert.ok(sample.wallMs < capMs, `actual process status exceeded cap: ${JSON.stringify(sample)}; ${stderr}`)
    const value = JSON.parse(response.content[0].text)
    if (typeof value.nudge === "string") leadSeen = value.nudge
    return value
  }
  const current = async (root, requireSeam = false) => {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const value = await status()
      if (value.root?.path === root && value.write_scope !== undefined && (!requireSeam || existsSync(marker))) {
        if (!busyIndex || root !== b || value.search?.index_error === "SQLITE_BUSY") return value
      }
      if (value.root?.path && value.root.path !== root) {
        assert.equal(value.root.path, a, "only the still-admitted A context may be shown while B is unresolved")
        assert.equal(value.admission.phase, "resolving_inputs")
        assert.equal(value.admission.writes, "refused")
        assert.match(value.status_detail, /^cached: .*Destination verification is pending/u)
        assert.ok(Number.isFinite(Date.parse(value.status_detail_from)))
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.fail(`no completed same-context status for ${root}; ${stderr}`)
  }
  // A cheap or cached same-context DB result can precede the later snapshot
  // phase. Qualification requires the actual blocked phase, not just that
  // earlier availability; keep the same readiness deadline and protocol caps.
  const first = await current(a, true)
  assert.equal(first.write_scope.mode, "workspace")
  assert.ok(first.status_detail_from, "slow current detail must retain its real computation start")
  assert.ok(existsSync(marker), "qualification must traverse the real SQLite seam")
  const inspection = JSON.parse(readFileSync(marker, "utf8"))
  assert.notEqual(inspection.pid, child.pid, "SQLite must run outside the MCP answering process")
  assert.equal(inspection.root, a)
  if (!busyIndex) {
    const deadline = Date.now() + 15000
    while (!existsSync(hostMarker) || !leadSeen) {
      assert.ok(Date.now() < deadline, `the real in-session reconciler never reached its configured host; ${stderr}`)
      await status()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.match(leadSeen, /^Your focused card/u)
    assert.deepEqual(readFileSync(hostCalls, "utf8").trim().split("\n"), ["inspect"], "desk_status cannot dispatch finish")
    const journal = spawnSync("git", ["--git-dir", bare, "for-each-ref", "--format=%(refname) %(objectname)"], { encoding: "utf8" })
    assert.equal(journal.status, 0, journal.stderr)
    assert.equal(journal.stdout, journalBefore, "desk_status cannot change the existing shared journal")
    assert.equal(readFileSync(path.join(a, ".git", "FETCH_HEAD"), "utf8"), fetchBefore, "desk_status must preserve the caller's FETCH_HEAD")
    assert.equal((await client.listTools()).tools.find((tool) => tool.name === "desk_status").annotations.readOnlyHint, true)
  }
  // Start a new blocked computation and qualify protocol control traffic on
  // another process, not on a stream with an in-process controller.
  await status()
  const controlStarted = Date.now()
  await Promise.all([client.ping(), client.listTools()])
  const controlMs = Date.now() - controlStarted
  assert.ok(controlMs < capMs, "actual process tools/list and ping exceeded cap")
  // Every desk_status call starts a short revalidation of the binding and answers without waiting for it. A call that
  // joins a revalidation which read the binding before it changed correctly reports A as current, so the change is made
  // only once no revalidation is in flight: then every later attempt reads the new binding.
  const idleDeadline = Date.now() + 15000
  while ((await status()).admission.writes !== "available") {
    assert.ok(Date.now() < idleDeadline, `admission never settled on A; ${stderr}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  // Hold the new desk's index through the first real open. A synchronous SQLite wait also blocks unrelated status replies.
  if (busyIndex) {
    const state = path.join(b, ".state")
    mkdirSync(state, { recursive: true })
    const writer = new Database(indexDbPath(state))
    t.after(() => writer.close())
    writer.exec("BEGIN EXCLUSIVE")
  }
  destination = "B"
  writeFileSync(config, JSON.stringify({ schema_version: 1, desk: { root: b, state_branch: "main" },
    desk_runtime: { semantic: "unsupported" } }))
  const second = await current(b)
  assert.equal(second.root.path, b)
  assert.equal(second.write_scope.mode, "workspace")
  assert.notEqual(second.status_detail_from, first.status_detail_from)
  if (!busyIndex) {
    for (const root of [a, b]) assert.equal(existsSync(indexDbPath(path.join(root, ".state"))), false, "read-only startup must leave both desks unindexed")
  }
  if (process.env.DESK_STATUS_DIAGNOSTICS === "1") t.after(() => {
    assert.ok(trace, "the answering MCP process must return its stage timings")
    assert.deepEqual(trace.requests.map(({ requestId }) => requestId), statusTimes.slice(0, trace.requests.length).map(({ call }) => call))
    assert.equal(trace.requests.length + trace.dropped.requests, statusTimes.length)
    assert.equal(trace.dropped.unattributedStages, 0)
    const inspection = trace.stages.find(({ stage }) => stage === "root_inspection")
    if (inspection) assert.equal(statusTimes[inspection.requestId - 1]?.destination, "A")
    if (!busyIndex) assert.equal(trace.stages.some(({ stage }) => stage === "index_pragma"), false, "a read-only child must not open a shared index")
    if (trace.dropped.stages) t.diagnostic(JSON.stringify({ dropped: trace.dropped }))
    else {
      assert.ok(inspection, "the first root inspection must identify its initiating status call")
      assert.ok(trace.stages.some(({ stage, synchronous }) => stage === "search_start" && synchronous))
      if (busyIndex) assert.ok(trace.stages.some(({ stage, synchronous }) => stage === "index_pragma" && synchronous))
    }
  })
  t.diagnostic(JSON.stringify({ phase, maxStatusMs: slowest.wallMs, statusCalls: statusTimes.length,
    controlMs, capMs, currentDestinationAfterReplacement: true,
    fields: ["state", "root.path", "write_scope.mode", "status_detail_from"] }))
})
}
