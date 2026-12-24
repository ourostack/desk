import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs"
import { join, relative } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { defaultTaskBoot, withStartupBoot } from "../../../../../plugins/desk/mcp/src/runtime/startup-boot.js"
import { mkTempRoot } from "../_temp_roots.js"
import { git, makeGitDesk, settled, writeActivation } from "../runtime/_admission_fixtures.js"
import { waitForProcessesGone } from "../runtime/_controller_exit.js"
import { startInProcess } from "../runtime/_in_process_desk.js"
import { bootstrapPath, indexPath, isolatedEnv } from "./_mcp_handshake.js"
import { openSession } from "./_mcp_session.js"

const preload = fileURLToPath(new URL("./focus_continuity_preload.cjs", import.meta.url))
const task = { track: "ops", slug: "harbor-lights" }

test("the first reply and both task route checks keep the original launch folder", async () => {
  const cwd = await mkTempRoot("desk-launch-route-")
  const folders = []
  const call = withStartupBoot({
    cwd, stateDir: cwd, env: { COPILOT_AGENT_SESSION_ID: "test" }, allowInTest: true,
    callTool: async () => ({ content: [] }),
    start: ({ folder }) => folders.push(folder),
  })
  await call({ name: "desk_status" })
  await defaultTaskBoot({
    env: {}, cwd, ...task, script: "served.js",
    exec: (_file, _args, options, done) => { folders.push(options.cwd); done(new Error("script gone")) },
    bootFn: ({ cwd }) => { folders.push(cwd); return null },
    waitMs: 20,
  })
  assert.deepEqual(folders, [cwd, cwd, cwd])
})

test("a proxy child keeps the saved binding ahead of the launch folder and respects read-only mode", async (t) => {
  const fixture = await makeGitDesk("desk-proxy-binding-")
  const env = isolatedEnv(fixture, {
    DESK_NEWEST_RELEASE: "0",
    DESK_MCP_LAUNCH_CWD: fixture.desk,
    DESK_RUNTIME_CACHE_DIR: "../runtime-cache",
    DESK_FOCUS_HANDOFF_TOKEN: "test",
  })
  const session = await startInProcess({
    argv: ["--activation-config", relative(fixture.desk, writeActivation(fixture)), "--degraded", "identity_unavailable"],
    cwd: fixture.root,
    env,
    handoffChannel: Object.assign(new EventEmitter(), { send() {} }),
  })
  t.after(() => session.close())
  const status = await session.statusUntil(settled)
  assert.equal(status.state, "degraded:identity_unavailable", JSON.stringify(status))
  assert.equal(status.root.path, fixture.desk)
  assert.equal(status.root.source, "activation-config")
  const result = await session.call("task_update", { ...task, status: "cancelled" })
  assert.equal(result.isError, true)
  assert.equal(result.payload.code, "identity_unavailable")
  assert.match(readFileSync(join(fixture.desk, "ops", "harbor-lights", "task.md"), "utf8"), /^status: active$/mu)
})

for (const entry of [indexPath, bootstrapPath]) {
  const idle = entry === bootstrapPath
  test(`${idle ? "the idle proxy" : "the running server"} closes a task after the launch folder is removed`, async (t) => {
    const fixture = await makeGitDesk("desk-launch-folder-")
    git(fixture.desk, "config", "user.name", "Desk Test")
    git(fixture.desk, "config", "user.email", "desk-test@example.invalid")
    const cwd = join(fixture.root, "project")
    mkdirSync(cwd)
    const log = join(fixture.root, "processes.jsonl")
    const session = await openSession({
      command: process.execPath,
      args: [entry, "--root", "../desk", "--activation-config", writeActivation(fixture), "--publication", "deferred"],
      cwd,
      env: isolatedEnv(fixture, {
        DESK: undefined,
        DESK_MCP_LAUNCH_CWD: join(fixture.home, "stale-proxy"),
        DESK_NEWEST_RELEASE: "0",
        DESK_MCP_IDLE_MS: "1200",
        NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
        DESK_TEST_PROCESS_LOG: log,
      }),
    })
    t.after(async () => {
      const closed = await session.close()
      assert.equal(closed.code, 0, session.stderr())
    })
    const status = await session.statusUntil(settled)
    assert.equal(status.state, "ready", JSON.stringify(status))
    assert.equal(status.root.path, fixture.desk)
    assert.equal(status.root.source, "explicit-root")
    if (idle) {
      const server = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).find(row => row.argv1 === indexPath)
      await waitForProcessesGone([server.pid])
    }
    rmdirSync(cwd)
    const update = await session.call("task_update", { ...task, status: "cancelled", note: "The ferry no longer runs." })
    assert.equal(update.isError, false, JSON.stringify(update.payload))
    assert.equal(update.payload.status, "updated", JSON.stringify(update.payload))
    const archived = await session.call("task_archive", task)
    assert.equal(archived.isError, false, JSON.stringify(archived.payload))
    assert.equal(archived.payload.status, "archived", JSON.stringify(archived.payload))
    assert.equal(existsSync(join(fixture.desk, "ops", "harbor-lights", "task.md")), false)
    const card = readFileSync(join(fixture.desk, "ops", "_archive", "harbor-lights", "task.md"), "utf8")
    assert.match(card, /^status: cancelled$/mu)
    assert.match(card, /The ferry no longer runs\./u)
  })
}
