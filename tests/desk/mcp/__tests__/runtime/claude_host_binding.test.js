import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
// A session that has just closed can still hold a fixture file for a moment on Windows, and the synchronous removal does not retry that refusal.
import { removeTree, removeTreeSync } from "../_remove_tree.js"
import { sessionClosed } from "./_session_closed.js"

const repoRoot = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))
const mcpRoot = path.join(repoRoot, "plugins", "desk", "mcp")
const pathsModule = await import("../../../../../plugins/desk/mcp/src/util/paths.js")
const entrypoint = await import("../../../../../plugins/desk/mcp/index.js")
const resolveRootScript = path.join(mcpRoot, "scripts", "resolve-desk-root.js")

function makeFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "desk-claude-binding-"))
  const dirs = {
    root,
    home: path.join(root, "home"),
    project: path.join(root, "project-desk"),
    codeRepo: path.join(root, "code-repo"),
    crew: path.join(root, "crew-workspace"),
    bound: path.join(root, "bound-desk"),
    envRoot: path.join(root, "env-desk"),
    pluginData: path.join(root, "plugin-data"),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  for (const desk of [dirs.project, dirs.bound, dirs.envRoot]) {
    mkdirSync(path.join(desk, "_meta"), { recursive: true })
    mkdirSync(path.join(desk, "_archive"), { recursive: true })
  }
  mkdirSync(path.join(dirs.crew, "_meta"), { recursive: true })
  mkdirSync(path.join(dirs.crew, "desks"), { recursive: true })
  writeFileSync(path.join(dirs.codeRepo, "AGENTS.md"), "# repo\n")
  mkdirSync(path.join(dirs.codeRepo, "_meta"), { recursive: true })
  return dirs
}

// Inherit the runner's environment (including any coverage hook in
// NODE_OPTIONS) but drop the host variables each case sets explicitly.
function childEnv(values) {
  const env = { ...process.env, ...values }
  for (const key of ["DESK", "DESK_ACTIVATION_CONFIG", "CLAUDE_PLUGIN_DATA", "CLAUDE_PROJECT_DIR"]) {
    if (!(key in values)) delete env[key]
  }
  return env
}

function writeBinding(pluginData, rootPath) {
  writeFileSync(
    path.join(pluginData, "desk.activation.json"),
    JSON.stringify({ schema_version: 1, desk: { root: rootPath } }),
  )
}

test("isDeskWorkspace recognizes solo desks and crew workspaces but not ordinary repos", () => {
  const fixture = makeFixture()
  try {
    assert.equal(pathsModule.isDeskWorkspace(fixture.project), true)
    assert.equal(pathsModule.isDeskWorkspace(fixture.crew), true)
    assert.equal(pathsModule.isDeskWorkspace(fixture.codeRepo), false, "_meta alone is not a desk")
    assert.equal(pathsModule.isDeskWorkspace(path.join(fixture.root, "missing")), false)
    assert.equal(pathsModule.isDeskWorkspace(""), false)
    assert.equal(pathsModule.isDeskWorkspace(undefined), false)
  } finally {
    removeTreeSync(fixture.root)
  }
})

test("a host project that is itself a desk outranks the saved binding and $DESK on every host", () => {
  const fixture = makeFixture()
  try {
    const configPath = path.join(fixture.pluginData, "desk.activation.json")
    writeBinding(fixture.pluginData, fixture.bound)
    mkdirSync(path.join(fixture.home, "ms-desk"), { recursive: true })
    const result = pathsModule.resolveDeskRootWithSource({
      activationConfigPath: configPath,
      env: { DESK: fixture.envRoot },
      homeDir: fixture.home,
      hostProjectRoot: fixture.project,
    })
    assert.equal(result.root, fixture.project)
    assert.equal(result.source, "host-project")
  } finally {
    removeTreeSync(fixture.root)
  }
})

test("explicit and host-session roots still outrank the host project", () => {
  const fixture = makeFixture()
  try {
    const explicit = pathsModule.resolveDeskRootWithSource({
      explicitRoot: fixture.bound,
      homeDir: fixture.home,
      hostProjectRoot: fixture.project,
    })
    assert.equal(explicit.source, "explicit-root")
    const hostSession = pathsModule.resolveDeskRootWithSource({
      hostSessionRoot: fixture.bound,
      homeDir: fixture.home,
      hostProjectRoot: fixture.project,
    })
    assert.equal(hostSession.source, "host-session-root")
  } finally {
    removeTreeSync(fixture.root)
  }
})

test("a host project that is not a desk is recorded and falls through without failing closed", () => {
  const fixture = makeFixture()
  try {
    const result = pathsModule.resolveDeskRootWithSource({
      env: { DESK: fixture.envRoot },
      homeDir: fixture.home,
      hostProjectRoot: fixture.codeRepo,
    })
    assert.equal(result.root, fixture.envRoot)
    assert.equal(result.source, "env:DESK")
    assert.deepEqual(result.tried.map((entry) => entry.source), ["host-project", "env:DESK"], "the folder is looked at first and recorded")
  } finally {
    removeTreeSync(fixture.root)
  }
})

test("startup activation config falls back to the Claude plugin data binding", () => {
  const fixture = makeFixture()
  try {
    const binding = path.join(fixture.pluginData, "desk.activation.json")
    assert.equal(
      entrypoint.resolveStartupActivationConfigPath({ args: {}, env: { CLAUDE_PLUGIN_DATA: fixture.pluginData } }),
      null,
      "no binding file yet means no activation config",
    )
    writeBinding(fixture.pluginData, fixture.bound)
    assert.equal(
      entrypoint.resolveStartupActivationConfigPath({ args: {}, env: { CLAUDE_PLUGIN_DATA: fixture.pluginData } }),
      binding,
    )
    assert.equal(
      entrypoint.resolveStartupActivationConfigPath({
        args: {},
        env: { CLAUDE_PLUGIN_DATA: fixture.pluginData, DESK_ACTIVATION_CONFIG: "/explicit.json" },
      }),
      "/explicit.json",
    )
    assert.equal(pathsModule.claudeBindingPath({ CLAUDE_PLUGIN_DATA: fixture.pluginData }), binding)
    assert.equal(pathsModule.claudeBindingPath({}), null)
  } finally {
    removeTreeSync(fixture.root)
  }
})

test("startup root resolution uses CLAUDE_PROJECT_DIR and the plugin data binding", () => {
  const fixture = makeFixture()
  try {
    writeBinding(fixture.pluginData, fixture.bound)
    const fromProject = entrypoint.resolveStartupDeskRoot({
      args: {},
      env: { CLAUDE_PROJECT_DIR: fixture.project, CLAUDE_PLUGIN_DATA: fixture.pluginData },
      homeDir: fixture.home,
    })
    assert.equal(fromProject.root, fixture.project, "a project folder that is a desk wins over the saved binding")
    assert.equal(fromProject.source, "host-project")
    const fromBinding = entrypoint.resolveStartupDeskRoot({
      args: {},
      env: { CLAUDE_PROJECT_DIR: fixture.codeRepo, CLAUDE_PLUGIN_DATA: fixture.pluginData },
      homeDir: fixture.home,
    })
    assert.equal(fromBinding.root, fixture.bound)
    assert.equal(fromBinding.source, "activation-config")
  } finally {
    removeTreeSync(fixture.root)
  }
})

test("main serves setup mode instead of exiting when no desk exists yet, and loads a desk created later in the same session", async () => {
  const fixture = makeFixture()
  const { startInProcess, idleSearchEngine } = await import("./_in_process_desk.js")
  const { callTool } = await import("../../../../../plugins/desk/mcp/src/server.js")
  let runtimeLoads = 0
  const desk = await startInProcess({
    argv: [],
    env: { HOME: fixture.home, CLAUDE_PROJECT_DIR: fixture.codeRepo, CLAUDE_PLUGIN_DATA: fixture.pluginData },
    homeDir: fixture.home,
    cwd: fixture.codeRepo,
    mcpRoot: "/fixture/mcp",
    runtimeImporter: async () => {
      runtimeLoads += 1
      return { callTool, createSearchEngine: () => idleSearchEngine() }
    },
  })
  // A work overlay's desk in the home folder: plain Desk with no binding must not bind it.
  mkdirSync(path.join(fixture.home, "ms-desk", "_meta"), { recursive: true })
  mkdirSync(path.join(fixture.home, "ms-desk", "_archive"), { recursive: true })
  try {
    const { payload: diagnostic } = await desk.call("desk_status", { detail: true })
    assert.equal(diagnostic.state, "degraded:no_desk_root")
    assert.equal(diagnostic.mode, "setup")
    assert.equal(diagnostic.status, "setup_required")
    assert.equal(diagnostic.reason, "no_desk_root")
    assert.equal(diagnostic.binding_path, path.join(fixture.pluginData, "desk.activation.json"))
    assert.deepEqual(
      diagnostic.paths_tried.map((entry) => entry.source),
      ["host-project", "home_fallback", "home_fallback"],
    )
    assert.doesNotMatch(JSON.stringify(diagnostic.paths_tried), /ms-desk/u)
    assert.equal(diagnostic.remediation[0].action, "run_first_run_bootstrap")
    assert.equal(diagnostic.remediation.at(-1).action, "check_binding")
    assert.match(diagnostic.summary, /no desk/iu)
    assert.equal(runtimeLoads, 0, "the runtime is not loaded without a desk")
    // First-run bootstrap creates the desk; the same session picks it up.
    const created = path.join(fixture.home, "desk")
    mkdirSync(path.join(created, "_meta"), { recursive: true })
    mkdirSync(path.join(created, "_archive"), { recursive: true })
    // A ready status carries no runtime detail when the runtime status misses its short budget (it then says "unavailable"), so wait for the detail the assertions read.
    const ready = await desk.statusUntil((payload) => payload.state === "ready" && payload.root && !payload.detail_pending)
    assert.equal(ready.root.path, created)
    assert.equal(ready.root.source, "home_fallback", "desk_status reports where the root came from")
    assert.equal(runtimeLoads, 1)
  } finally {
    await desk.close()
    await removeTree(fixture.root)
  }
})

test("a ready status whose runtime detail misses its budget says so, names the admitted desk, and carries the rest once the detail lands", async () => {
  const fixture = makeFixture()
  const { startInProcess, idleSearchEngine } = await import("./_in_process_desk.js")
  const { callTool } = await import("../../../../../plugins/desk/mcp/src/server.js")
  const created = path.join(fixture.home, "desk")
  mkdirSync(path.join(created, "_meta"), { recursive: true })
  mkdirSync(path.join(created, "_archive"), { recursive: true })
  // The runtime's own desk_status answers after 300 ms, well past the 120 ms detail budget, as on a loaded machine.
  const desk = await startInProcess({
    argv: [],
    env: { HOME: fixture.home, CLAUDE_PROJECT_DIR: fixture.codeRepo, CLAUDE_PLUGIN_DATA: fixture.pluginData },
    homeDir: fixture.home,
    cwd: fixture.codeRepo,
    mcpRoot: "/fixture/mcp",
    runtimeImporter: async () => ({
      callTool: async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 300))
        return callTool(...args)
      },
      createSearchEngine: () => idleSearchEngine(),
    }),
  })
  try {
    const first = await desk.statusUntil((payload) => payload.state === "ready")
    assert.deepEqual(first.root, { path: created, source: "home_fallback" }, "the detail missed its budget, and the status still names the desk the session admitted")
    assert.equal(first.detail_pending, true)
    assert.equal(first.write_scope, undefined, "the rest of the detail is not there yet")
    assert.match(first.status_detail, /^unavailable: /u)
    const detailed = await desk.statusUntil((payload) => payload.state === "ready" && payload.root && !payload.detail_pending)
    assert.equal(detailed.root.path, created)
    assert.equal(detailed.root.valid, true)
  } finally {
    await desk.close()
    await removeTree(fixture.root)
  }
})

test("main reports a wrong explicit root as degraded:root_unavailable, never as setup mode", async () => {
  const fixture = makeFixture()
  const { admitInProcess } = await import("./_in_process_desk.js")
  try {
    const started = await admitInProcess({
      argv: ["--root", path.join(fixture.root, "missing")],
      env: { HOME: fixture.home },
      homeDir: fixture.home,
      mcpRoot: "/fixture/mcp",
      diagnosticServerStarter: () => assert.fail("explicit misconfiguration must not become setup mode"),
      runtimeImporter: async () => assert.fail("runtime must not load"),
    })
    assert.equal(started.snapshot.state, "degraded:root_unavailable")
    assert.match(started.snapshot.diagnostic.observed.message, /--root path does not exist/u)
  } finally {
    await removeTree(fixture.root)
  }
})

test("a saved binding to a missing folder degrades to root_unavailable, binds no other desk, and upgrades in place once the folder exists", async () => {
  const fixture = makeFixture()
  const { startInProcess, idleSearchEngine } = await import("./_in_process_desk.js")
  const { callTool } = await import("../../../../../plugins/desk/mcp/src/server.js")
  // Both home-folder desks exist, and $DESK names a third: none may stand in for the binding.
  for (const home of ["desk", "ms-desk"]) {
    mkdirSync(path.join(fixture.home, home, "_meta"), { recursive: true })
    mkdirSync(path.join(fixture.home, home, "_archive"), { recursive: true })
  }
  const moved = path.join(fixture.root, "moved-desk")
  writeBinding(fixture.pluginData, moved)
  const bindingPath = path.join(fixture.pluginData, "desk.activation.json")
  let runtimeLoads = 0
  const desk = await startInProcess({
    argv: [],
    env: { HOME: fixture.home, DESK: fixture.envRoot, CLAUDE_PROJECT_DIR: fixture.codeRepo, CLAUDE_PLUGIN_DATA: fixture.pluginData },
    homeDir: fixture.home,
    cwd: fixture.codeRepo,
    mcpRoot: "/fixture/mcp",
    diagnosticServerStarter: () => assert.fail("a binding to a missing folder is not setup mode"),
    runtimeImporter: async () => {
      runtimeLoads += 1
      return { callTool, createSearchEngine: () => idleSearchEngine() }
    },
  })
  try {
    const degraded = await desk.statusUntil((payload) => payload.state !== "admitting")
    assert.equal(degraded.state, "degraded:root_unavailable")
    assert.equal(degraded.status, "degraded")
    assert.deepEqual(degraded.root, { path: moved, source: "activation-config", problem: "does not exist", activation_config: bindingPath })
    assert.match(degraded.admission.summary, /does not fall back to another desk/u)
    assert.match(degraded.fix, new RegExp(`names ${moved.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u"))
    assert.match(degraded.fix, /Restore access/u)
    assert.doesNotMatch(degraded.fix, /bootstrap|override/u)
    assert.match(degraded.fix, /call desk_status/u)
    const read = await desk.call("desk_search", { query: "anything" })
    assert.equal(read.isError, true)
    assert.equal(read.payload.code, "root_unavailable")
    const write = await desk.call("task_create", { track: "ops", slug: "refused-write", title: "Refused" })
    assert.equal(write.isError, true)
    assert.equal(write.payload.code, "root_unavailable")
    assert.equal(runtimeLoads, 0, "no other desk was bound")

    // The desk comes back where the binding says: the same session upgrades with no restart.
    mkdirSync(path.join(moved, "_meta"), { recursive: true })
    mkdirSync(path.join(moved, "_archive"), { recursive: true })
    // A ready status carries no runtime detail when the runtime status misses its short budget (it then says "unavailable"), so wait for the detail the assertions read.
    const ready = await desk.statusUntil((payload) => payload.state === "ready" && payload.root && !payload.detail_pending)
    assert.equal(ready.root.path, moved)
    assert.equal(ready.root.source, "activation-config")
    assert.equal(runtimeLoads, 1)
  } finally {
    await desk.close()
    await removeTree(fixture.root)
  }
})

test("a $DESK naming a missing folder degrades to root_unavailable with a DESK fix and never binds ~/desk", async () => {
  const fixture = makeFixture()
  const { admitInProcess } = await import("./_in_process_desk.js")
  mkdirSync(path.join(fixture.home, "desk", "_meta"), { recursive: true })
  mkdirSync(path.join(fixture.home, "desk", "_archive"), { recursive: true })
  const missing = path.join(fixture.root, "gone-desk")
  try {
    const start = (destination) => admitInProcess({
      argv: [],
      env: { HOME: fixture.home, DESK: destination, CLAUDE_PLUGIN_DATA: fixture.pluginData },
      homeDir: fixture.home,
      mcpRoot: "/fixture/mcp",
      diagnosticServerStarter: () => assert.fail("a set $DESK is not setup mode"),
      runtimeImporter: async () => assert.fail("no other desk may be bound"),
    })
    const started = await start(missing)
    assert.equal(started.snapshot.state, "degraded:root_unavailable")
    assert.deepEqual(started.snapshot.diagnostic.root, { path: missing, source: "env:DESK", problem: "does not exist", activation_config: null })
    assert.equal(started.snapshot.diagnostic.binding_path, path.join(fixture.pluginData, "desk.activation.json"))
    assert.deepEqual(started.snapshot.diagnostic.paths_tried.at(-1), { path: missing, source: "env:DESK" })
    assert.match(started.snapshot.fix, /The DESK environment variable names/u)
    assert.match(started.snapshot.fix, /correct the explicit destination/u)
    assert.match(started.snapshot.fix, /start a new desk.*desk:first-run-bootstrap/u)
    const link = path.join(fixture.root, "moved-desk")
    symlinkSync(fixture.envRoot, link, process.platform === "win32" ? "junction" : "dir")
    await removeTree(fixture.envRoot)
    writeFileSync(missing, "not a folder")
    for (const destination of [missing, path.join(missing, "sub", "desk"), link, path.join(link, "desk")]) {
      const occupied = await start(destination)
      assert.equal(occupied.snapshot.state, "degraded:root_unavailable")
      assert.doesNotMatch(occupied.snapshot.fix, /bootstrap/u)
    }
  } finally {
    await removeTree(fixture.root)
  }
})

test("an empty ~/desk is not a desk: with no binding, main serves setup mode instead of binding it", async () => {
  const fixture = makeFixture()
  const { startInProcess } = await import("./_in_process_desk.js")
  mkdirSync(path.join(fixture.home, "desk"), { recursive: true })
  const desk = await startInProcess({
    argv: [],
    env: { HOME: fixture.home },
    cwd: fixture.root,
    homeDir: fixture.home,
    mcpRoot: "/fixture/mcp",
    runtimeImporter: async () => assert.fail("an empty ~/desk must not be bound"),
  })
  try {
    const { payload } = await desk.call("desk_status", { detail: true })
    assert.equal(payload.state, "degraded:no_desk_root")
    assert.equal(payload.mode, "setup")
    assert.deepEqual(payload.paths_tried.map((entry) => entry.path), [
      fixture.root,
      path.join(fixture.home, "desk"),
      path.join(fixture.home, "worker-workspace"),
    ])
  } finally {
    await desk.close()
    await removeTree(fixture.root)
  }
})

test("resolve-desk-root runs when its path goes through a symlink, as under the macOS $TMPDIR or a symlinked ~/.claude", async () => {
  const fixture = makeFixture()
  try {
    const link = path.join(fixture.root, "linked-plugin")
    symlinkSync(path.dirname(mcpRoot), link, process.platform === "win32" ? "junction" : "dir")
    const linkedScript = path.join(link, "mcp", "scripts", "resolve-desk-root.js")
    const root = execFileSync(process.execPath, [linkedScript, "--root-only"], {
      encoding: "utf8",
      env: childEnv({ HOME: fixture.home, DESK: fixture.envRoot }),
    })
    assert.equal(root, fixture.envRoot, "the symlinked spelling still runs the script")

    const { isEntrypoint } = await import(pathToFileURL(resolveRootScript))
    const scriptUrl = pathToFileURL(resolveRootScript).href
    assert.equal(isEntrypoint(linkedScript, scriptUrl), true)
    assert.equal(isEntrypoint(resolveRootScript, scriptUrl), true)
    assert.equal(isEntrypoint(path.join(mcpRoot, "index.js"), scriptUrl), false, "another script is not this one")
    assert.equal(isEntrypoint(path.join(fixture.root, "missing.js"), scriptUrl), false)
    assert.equal(isEntrypoint(undefined, scriptUrl), false)
    assert.equal(isEntrypoint(), false, "under the test runner this module is not the entrypoint")
  } finally {
    removeTreeSync(fixture.root)
  }
})

test("resolve-desk-root script reports the same root the server would use", () => {
  const fixture = makeFixture()
  try {
    const run = (env) => JSON.parse(execFileSync(process.execPath, [resolveRootScript], {
      encoding: "utf8",
      env: childEnv({ HOME: fixture.home, ...env }),
    }))
    const project = run({ CLAUDE_PROJECT_DIR: fixture.project })
    assert.equal(project.root, fixture.project)
    assert.equal(project.source, "host-project")
    const none = run({ CLAUDE_PROJECT_DIR: fixture.codeRepo, CLAUDE_PLUGIN_DATA: fixture.pluginData })
    assert.equal(none.root, null)
    assert.equal(none.binding_path, path.join(fixture.pluginData, "desk.activation.json"))
    assert.ok(none.tried.length >= 3)
    assert.ok(none.tried.every((entry) => !entry.path.endsWith(`${path.sep}ms-desk`)))
  } finally {
    removeTreeSync(fixture.root)
  }
})

test("#2682: a different host project keeps the binding and reports cwd_mismatch in boot, desk_status, stderr, and write replies", async (t) => {
  const { spawnSync } = await import("node:child_process")
  const { resolveBootRoot } = await import("../../../../../plugins/desk/mcp/src/runtime/boot.js")
  const { formatBootText } = await import("../../../../../plugins/desk/mcp/src/runtime/boot-text.js")
  const { rootStatus } = await import("../../../../../plugins/desk/mcp/src/runtime/status-root.js")
  const { compactStatus } = await import("../../../../../plugins/desk/mcp/src/runtime/status-compact.js")
  const { createDeskSession } = await import("../../../../../plugins/desk/mcp/src/runtime/desk-session.js")
  const server = await import("../../../../../plugins/desk/mcp/src/server.js")

  const fixture = makeFixture()
  t.after(() => removeTree(fixture.root))
  const run = (cwd, args) => {
    const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
    assert.equal(r.status, 0, r.stderr)
  }
  writeFileSync(path.join(fixture.bound, "_meta", "seed.md"), "seed\n")
  run(fixture.bound, ["init", "-q", "-b", "main"])
  run(fixture.bound, ["config", "user.email", "t@example.com"])
  run(fixture.bound, ["config", "user.name", "T"])
  run(fixture.bound, ["add", "."])
  run(fixture.bound, ["commit", "-q", "-m", "seed"])
  const wt = path.join(fixture.root, "bound-wt")
  run(fixture.bound, ["worktree", "add", "-q", "-b", "wt-lane", wt])
  mkdirSync(path.join(wt, "_archive"), { recursive: true })
  writeBinding(fixture.pluginData, fixture.bound)

  const envNoProject = childEnv({ HOME: fixture.home, CLAUDE_PLUGIN_DATA: fixture.pluginData, CLAUDE_PROJECT_DIR: fixture.codeRepo })
  // 1. resolveStartupDeskRoot + resolveBootRoot + formatBootText surface the mismatch.
  const resolved = entrypoint.resolveStartupDeskRoot({ args: {}, env: envNoProject, cwd: wt, homeDir: fixture.home })
  assert.equal(resolved.root, fixture.bound)
  assert.equal(resolved.source, "activation-config")
  assert.equal(resolved.cwd_mismatch.kind, "worktree")
  assert.match(resolved.cwd_mismatch.warning, /different Git worktree of this desk/u)

  const bootRoot = resolveBootRoot({ env: envNoProject, cwd: wt, homeDir: fixture.home })
  assert.equal(bootRoot.cwd_mismatch.kind, "worktree")
  const bootText = formatBootText({ status: "ready", root: bootRoot, degraded: [], pending: [], instructions: [] })
  assert.match(bootText, /Warning: Launch cwd \(.+bound-wt\) is a different Git worktree/u)

  // With CLAUDE_PROJECT_DIR set to the worktree, the worktree itself binds with no mismatch.
  const envWithProject = { ...envNoProject, CLAUDE_PROJECT_DIR: wt }
  const matched = entrypoint.resolveStartupDeskRoot({ args: {}, env: envWithProject, cwd: wt, homeDir: fixture.home })
  assert.equal(matched.root, wt)
  assert.equal(matched.cwd_mismatch, undefined)

  // 2. rootStatus & compactStatus preserve valid cwd_mismatch and ignore malformed values.
  assert.equal((await rootStatus(fixture.bound, { source: "activation-config", cwd_mismatch: resolved.cwd_mismatch })).cwd_mismatch.kind, "worktree")
  assert.equal("cwd_mismatch" in await rootStatus(fixture.bound, { source: "activation-config", cwd_mismatch: { bad: true } }), false)
  const compact = compactStatus({
    status: "ok", state: "ready",
    root: { path: fixture.bound, source: "activation-config", cwd_mismatch: resolved.cwd_mismatch },
    admission: { summary: "ok", blockers: [] },
  })
  assert.equal(compact.root.cwd_mismatch.kind, "worktree")
  assert.ok(compact.notes.includes(resolved.cwd_mismatch.warning))

  // 3. Full session logs warning to stderr, carries cwd_mismatch in detail_pending and full/compact desk_status,
  //    and attaches cwd_mismatch to write tool replies (never read tools).
  const logs = []
  let holdStatus = true
  const session = createDeskSession({
    args: { person: null },
    env: envNoProject,
    deskStateDir: path.join(fixture.root, "state"),
    readinessStateHome: path.join(fixture.root, "readiness"),
    stderr: { write: (line) => logs.push(line) },
    resolveInputs: async () => ({
      root: resolved,
      activation: {
        activationStatus: null,
        readinessPolicy: { lexical: "required", semantic: "unsupported", write_authority: "workspace", authority_provider: null, root: "workspace" },
        stateBranch: null,
      },
    }),
    loadRuntime: async () => ({
      runtimeServer: {
        ...server,
        createSearchEngine: () => ({ warm() {}, noteChange() {}, async close() {}, searchStatus: () => ({ state: "ready", message: "Search is ready." }) }),
        callTool: async (opts) => {
          if (opts.name === "desk_status" && holdStatus) {
            await new Promise((resolve) => setTimeout(resolve, 250))
          }
          return server.callTool(opts)
        },
      },
      runtimeStatus: { state: "ready" },
    }),
    setupDiagnostic: () => ({ status: "setup_required", mode: "setup", summary: "no desk" }),
  })
  t.after(() => sessionClosed({ session }))
  await session.admission.refresh({ force: true })
  assert.ok(logs.some((line) => line.includes("warning:") && line.includes("different Git worktree")), JSON.stringify(logs))

  // detail_pending status answer still reports root.cwd_mismatch and notes.
  const pendingStatus = JSON.parse((await session.callTool({ name: "desk_status" })).content[0].text)
  assert.equal(pendingStatus.detail_pending, true)
  assert.equal(pendingStatus.root.cwd_mismatch.kind, "worktree")
  assert.ok(pendingStatus.notes.includes(resolved.cwd_mismatch.warning))
  holdStatus = false

  // Write tool reply carries cwd_mismatch; read tool does not.
  const created = JSON.parse((await session.callTool({ name: "task_create", input: { track: "t", slug: "check-warn", title: "Check warn" } })).content[0].text)
  assert.equal(created.status, "created")
  assert.equal(created.cwd_mismatch, resolved.cwd_mismatch.warning)

  const searched = JSON.parse((await session.callTool({ name: "desk_ready", input: {} })).content[0].text)
  assert.equal("cwd_mismatch" in searched, false)
})

