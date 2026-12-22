// The bounded headless runner for the waste evaluator. A fake `spawn` stands in
// for the agent CLI everywhere: no test starts a real process. Nothing the
// child prints is returned beyond a stable state code and the cost number.

import { test, mock } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import * as headless from "../../../../../plugins/desk/mcp/src/factory/headless.js"

import {
  HEADLESS_ARGV,
  HEADLESS_BUDGET_USD,
  HEADLESS_TIMEOUT_MS,
  CHILD_ENV_ALLOW,
  childEnvironment,
  billingVariableBlocks,
  findAgentCli,
  hostSupported,
  neverReachedModel, probeSignIn,
  resolveLaunch,
  runHeadless,
} from "../../../../../plugins/desk/mcp/src/factory/headless.js"
import { removeTreeSync } from "../_remove_tree.js"

test("the shared triage child environment strips credentials without changing evaluator argv", () => {
  const before = HEADLESS_ARGV({ briefPaths: ["/brief"], evaluationDir: "/evaluation", logDirs: [] })
  const env = childEnvironment({ HOME: "/subscription-home", PATH: "/native", ANTHROPIC_API_KEY: "never-child",
    CMUX_SURFACE_ID: "never-child", NODE_OPTIONS: "--require never-child", LC_ALL: "C" })
  assert.deepEqual(env, { HOME: "/subscription-home", PATH: "/native", LC_ALL: "C", DESK_FACTORY_HEADLESS: "1" })
  assert.deepEqual(HEADLESS_ARGV({ briefPaths: ["/brief"], evaluationDir: "/evaluation", logDirs: [] }), before)
})

// A scripted fake child. `script(child)` runs on the next tick and may emit
// output, `close` or `error`. `kill` records the signal.
function fakeSpawn(scripts) {
  const calls = []
  const queue = Array.isArray(scripts) ? [...scripts] : [scripts]
  function spawn(cmd, args, opts) {
    const script = queue.length > 1 ? queue.shift() : queue[0]
    const child = new EventEmitter()
    child.pid = 4000 + calls.length
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.destroyed = []
    child.stdout.destroy = () => child.destroyed.push("stdout")
    child.stderr.destroy = () => child.destroyed.push("stderr")
    child.kills = []
    child.kill = (signal) => {
      child.kills.push(signal)
      return true
    }
    calls.push({ cmd, args, opts, child })
    if (script === "throw-enoent") {
      throw Object.assign(new Error("spawn"), { code: "ENOENT" })
    }
    if (script === "throw-other") {
      throw Object.assign(new Error("spawn"), { code: "EACCES" })
    }
    setImmediate(() => script(child))
    return child
  }
  spawn.calls = calls
  return spawn
}

const finish = (stdout, code = 0) => (child) => {
  if (stdout !== undefined) {
    child.stdout.emit("data", Buffer.from(stdout))
  }
  child.stderr.emit("data", Buffer.from("secret stderr text"))
  child.emit("close", code, null)
}

const status = (obj, code = 0) => finish(JSON.stringify(obj), code)
const SUB = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max", email: "a@b.c", orgName: "o" }
const okRun = { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.25 }

const baseOpts = (over = {}) => ({
  env: { PATH: "/bin", HOME: "/h" },
  job: { host: "claude-code" },
  dirExists: () => true,
  briefPaths: ["/b/one.json", "/b/two.json"],
  evaluationDir: "/e/job1",
  logDirs: ["/l/a", "/l/b", "/l/a"],
  workDir: "/scratch/run",
  cli: "/bin/claude",
  signIn: { state: "subscription" },
  ...over,
})

test("constants are the named values", () => {
  assert.equal(HEADLESS_BUDGET_USD, 1)
  assert.equal(HEADLESS_TIMEOUT_MS, 900000)
  assert.equal(CHILD_ENV_ALLOW.prefixes.includes("LC_"), true)
  assert.equal(CHILD_ENV_ALLOW.names.includes("CLAUDE_CONFIG_DIR"), true)
})

test("the argv is the pinned list exactly", () => {
  const argv = HEADLESS_ARGV({ briefPaths: ["/b/one.json", "/b/two.json"], evaluationDir: "/e/job1", logDirs: ["/l/a", "/l/b", "/l/a"] })
  assert.deepEqual(argv, [
    "-p",
    "Label the waste in these evaluator briefs with desk:factory-evaluator: /b/one.json /b/two.json.",
    "--agent",
    "desk:observer",
    "--output-format",
    "json",
    "--max-budget-usd",
    "1",
    "--no-session-persistence",
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    "Read",
    "Grep",
    "Glob",
    "Write",
    "--add-dir",
    "/e/job1",
    "--add-dir",
    "/l/a",
    "--add-dir",
    "/l/b",
  ])
})

test("context generation and privacy use distinct fixed prompts without changing run protections", async () => {
  for (const purpose of ["task_context", "context_privacy"]) {
    const spawn = fakeSpawn(status(okRun))
    assert.equal((await runHeadless(baseOpts({ spawn, purpose }))).state, "ran")
    const args = spawn.calls[0].args
    assert.ok(args[1].includes("desk:factory-task-context"))
    assert.ok(args[1].includes(purpose === "context_privacy" ? "privacy" : "Generate"))
    assert.ok(args.includes("--no-session-persistence"))
    assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk")
    assert.equal(args[args.indexOf("--max-budget-usd") + 1], "1")
  }
  assert.throws(() => HEADLESS_ARGV({ briefPaths: [], evaluationDir: "/e", logDirs: [], purpose: "SENTINEL" }), TypeError)
})

test("context children explicitly load the producer's Desk source instead of an older installed plugin", async () => {
  const declared = path.join(os.tmpdir(), "declared Desk plugin")
  const claude = path.join(os.tmpdir(), "Claude Desk plugin")
  const bundled = fileURLToPath(new URL("../../../../../plugins/desk", import.meta.url))
  for (const { env, expected } of [
    { env: { DESK_PLUGIN_ROOT: declared, CLAUDE_PLUGIN_ROOT: claude }, expected: declared },
    { env: { CLAUDE_PLUGIN_ROOT: claude }, expected: claude },
    { env: {}, expected: bundled },
  ]) {
    for (const purpose of ["task_context", "context_privacy"]) {
      const spawn = fakeSpawn(status(okRun))
      assert.equal((await runHeadless(baseOpts({ env, purpose, spawn }))).state, "ran")
      const args = spawn.calls[0].args
      assert.ok(args.includes("--plugin-dir"), "the native child must not silently load the ambient old Desk")
      assert.equal(path.resolve(args[args.indexOf("--plugin-dir") + 1]), expected)
    }
  }
})

test("a relative source with spaces resolves in the producer, not the child's scratch cwd", async () => {
  const relative = path.join("relative source", "Desk plugin")
  const expected = path.resolve(relative)
  const spawn = fakeSpawn(status(okRun))
  assert.equal((await runHeadless(baseOpts({
    env: { DESK_PLUGIN_ROOT: relative }, purpose: "task_context", spawn,
  }))).state, "ran")
  const call = spawn.calls[0]
  const selected = call.args[call.args.indexOf("--plugin-dir") + 1]
  assert.equal(path.resolve(call.opts.cwd, selected), expected)
})

test("legacy labels do not inspect an unused plugin-root declaration", async () => {
  const spawn = fakeSpawn(status(okRun))
  assert.equal((await runHeadless(baseOpts({ env: { DESK_PLUGIN_ROOT: 5 }, spawn }))).state, "ran")
  assert.equal(spawn.calls[0].args.includes("--plugin-dir"), false)
})

const SOURCE_VERSION = "3.2.0-alpha.1"
const sourceDetails = (version = SOURCE_VERSION, source = "desk@inline", skills = "factory-evaluator, factory-task-context") =>
  `desk ${version}\n  Description: Synthetic Desk\n  Source: ${source}\n\nComponent inventory\n  Skills (2)  ${skills}\n  Agents (0)\n  Hooks (0)\n  MCP servers (0)\n  LSP servers (0)\n`
function sourceFixture() {
  const pluginRoot = mkdtempSync(path.join(os.tmpdir(), "desk-source-check-"))
  const row = { id: "desk@inline", version: SOURCE_VERSION, scope: "session", enabled: true, installPath: pluginRoot }
  const options = baseOpts({ pluginRoot, pluginVersion: SOURCE_VERSION })
  return { row, options }
}
async function qualify(options) {
  assert.equal(typeof headless.qualifyHeadlessSource, "function", "context sources need effective native qualification")
  return headless.qualifyHeadlessSource(options)
}

test("native source qualification checks the effective winner without a prompt or model session", async () => {
  const { row, options } = sourceFixture()
  const spawn = fakeSpawn([status([row]), finish(sourceDetails())])
  const children = [], exited = []
  assert.deepEqual(await qualify({
    ...options, spawn, env: { HOME: "/signed-in", CLAUDE_CONFIG_DIR: "/configured", NODE_OPTIONS: "private" },
    onChild: (pid) => children.push(pid), onChildExit: (pid) => exited.push(pid),
  }), { state: "qualified" })
  assert.deepEqual(children, [4000, 4001])
  assert.deepEqual(exited, children)
  for (const [index, call] of spawn.calls.entries()) {
    assert.equal(call.cmd, "/bin/claude")
    assert.equal(call.opts.cwd, "/scratch/run")
    assert.deepEqual(call.opts.env, { HOME: "/signed-in", CLAUDE_CONFIG_DIR: "/configured", DESK_FACTORY_HEADLESS: "1" })
    assert.deepEqual(call.opts.stdio, ["ignore", "pipe", "pipe"])
    assert.deepEqual(call.args, [
      "--plugin-dir", options.pluginRoot,
      "--add-dir", "/e/job1", "--add-dir", "/l/a", "--add-dir", "/l/b",
      "--permission-mode", "dontAsk", "plugin", ...(index === 0 ? ["list", "--json"] : ["details", "desk"]),
    ], "a nonvariadic flag must terminate --add-dir before the metadata subcommand")
    assert.equal(call.args.includes("-p"), false)
    assert.equal(call.args.includes("--print"), false)
  }
})

test("native source qualification refuses a missing, disabled, ambiguous or mismatched inline source", async () => {
  const { row, options } = sourceFixture()
  for (const rows of [
    [], null, {}, [row, row], [{ ...row, id: "desk@ourostack" }], [{ ...row, enabled: false }],
    [{ ...row, enabled: "true" }], [{ ...row, scope: "user" }], [{ ...row, version: "3.2.0-alpha.0" }],
    [{ ...row, installPath: os.tmpdir() }], [{ ...row, installPath: 5 }],
    [{ ...row, installPath: path.join(options.pluginRoot, "missing") }],
  ]) {
    const spawn = fakeSpawn([status(rows), finish(sourceDetails())])
    assert.deepEqual(await qualify({ ...options, spawn }), { state: "source_unqualified" })
    assert.equal(spawn.calls.length, 1, "a bad inventory must not progress to another child")
  }
})

test("an enabled inline list entry cannot hide a different effective source or missing task-context skill", async () => {
  const { row, options } = sourceFixture()
  for (const details of [
    sourceDetails(SOURCE_VERSION, "desk@managed"),
    sourceDetails("3.2.0-alpha.0"),
    sourceDetails(SOURCE_VERSION, "desk@inline", "factory-evaluator, factory-task-context-extra"),
    sourceDetails().replace("Skills (2)", "Skills (3)"),
    sourceDetails().replace("Skills (2)", "Skills (unknown)"),
    sourceDetails().replace("  Skills (2)  factory-evaluator, factory-task-context", "  Skills (0)"),
    sourceDetails().replace("  Source: desk@inline", "  Source: desk@inline\n  Source: desk@managed"),
    `${sourceDetails()}\ndesk ${SOURCE_VERSION}\n`,
    sourceDetails().replace(`desk ${SOURCE_VERSION}\n`, `Description: desk ${SOURCE_VERSION}\n`),
    sourceDetails().replace("  Agents (0)", "  Skills (1)  factory-task-context\n  Agents (0)"),
    "not supported",
    "",
  ]) {
    assert.deepEqual(await qualify({ ...options, spawn: fakeSpawn([status([row]), finish(details)]) }),
      { state: "source_unqualified" })
  }
})

test("source metadata failures stay bounded and return no CLI output, path or error text", async () => {
  const { row, options } = sourceFixture()
  for (const script of [finish("private malformed"), finish("x".repeat(70000)), status([row], 1),
    "throw-enoent", "throw-other", (child) => child.emit("error", new Error("private error"))]) {
    assert.deepEqual(await qualify({ ...options, spawn: fakeSpawn(script) }), { state: "source_unqualified" })
  }
  for (const [script, hung] of [[finish("x".repeat(70000)), false], [finish(sourceDetails(), 1), false], [() => {}, true]]) {
    const spawn = fakeSpawn([status([row]), script])
    assert.deepEqual(await qualify({ ...options, spawn, timeoutMs: 20 }), { state: "source_unqualified" })
    if (hung) assert.deepEqual(spawn.calls[1].child.kills, ["SIGKILL"])
  }
})

test("source qualification resolves Windows shims through the same native launch path", async () => {
  const { row, options } = sourceFixture()
  const spawn = fakeSpawn([status([row]), finish(sourceDetails())])
  assert.deepEqual(await qualify({
    ...options, cli: "C:\\bin\\claude.cmd", platform: "win32", execPath: "C:\\node.exe",
    readFile: () => JSON.stringify({ bin: "cli.js" }), spawn,
  }), { state: "qualified" })
  assert.equal(spawn.calls[0].cmd, "C:\\node.exe")
  assert.equal(spawn.calls[0].args[0], "C:\\bin\\node_modules\\@anthropic-ai\\claude-code\\cli.js")
})

test("source qualification refuses an unlaunchable shim without starting a process", async () => {
  const { options } = sourceFixture()
  const spawn = fakeSpawn(status([]))
  assert.deepEqual(await qualify({
    ...options, cli: "C:\\bin\\claude.cmd", platform: "win32", readFile: () => "invalid", spawn,
  }), { state: "source_unqualified" })
  assert.equal(spawn.calls.length, 0)
})

test("source qualification rejects nested, billable or unidentifiable launches before any metadata child", async () => {
  const { options } = sourceFixture()
  for (const overrides of [
    { pluginRoot: "" }, { pluginVersion: "" }, { env: { DESK_FACTORY_HEADLESS: "1" } },
    { env: { ANTHROPIC_API_KEY: "synthetic" } },
  ]) {
    const spawn = fakeSpawn(status([]))
    assert.deepEqual(await qualify({ ...options, ...overrides, spawn }), { state: "source_unqualified" })
    assert.equal(spawn.calls.length, 0)
  }
  assert.deepEqual(await qualify({ ...options, timeoutMs: 0 }), { state: "source_unqualified" })
  assert.deepEqual(await probeSignIn({ cli: "/must-not-start", env: { ANTHROPIC_API_KEY: "synthetic" } }),
    { state: "disabled_would_bill" })
  assert.equal((await runHeadless({ env: { DESK_FACTORY_HEADLESS: "1" } })).state, "headless_session")
})

test("a context model uses the qualified frozen root even if its caller environment changes", async () => {
  const spawn = fakeSpawn(status(okRun))
  const pluginRoot = path.resolve("qualified plugin")
  const output = await runHeadless(baseOpts({
    spawn, purpose: "task_context", pluginRoot, env: { DESK_PLUGIN_ROOT: "changed plugin" },
  }))
  assert.equal(output.state, "ran")
  const args = spawn.calls[0].args
  assert.equal(args[args.indexOf("--plugin-dir") + 1], pluginRoot)
})

// Fixture paths are built the way the platform builds them, and the program is named the way the platform names it.
const CLI_NAME = process.platform === "win32" ? "claude.exe" : "claude"
const at = (...parts) => path.join(...parts)

test("findAgentCli prefers DESK_AGENT_CLI, then PATH, then the fixed locations, else null", () => {
  const present = new Set()
  const exists = (p) => present.has(p)
  const explicit = at("/x", "agent")
  const onPath = at("/v/bin", CLI_NAME)
  const local = at("/home/me/.local/bin", CLI_NAME)
  const claudeLocal = at("/home/me/.claude/local", CLI_NAME)
  const configured = at("/cfg/claude/local", CLI_NAME)
  const env = { DESK_AGENT_CLI: explicit, PATH: [at("/u/bin"), at("/v/bin")].join(path.delimiter), HOME: "/home/me" }
  present.add(explicit).add(onPath).add(local).add(claudeLocal)
  assert.equal(findAgentCli({ env, exists }), explicit)
  present.delete(explicit)
  assert.equal(findAgentCli({ env, exists }), onPath)
  present.delete(onPath)
  assert.equal(findAgentCli({ env, exists }), claudeLocal)
  present.add(configured)
  assert.equal(findAgentCli({ env: { ...env, CLAUDE_CONFIG_DIR: "/cfg/claude" }, exists }), configured, "the Claude config directory moves the fixed location")
  present.delete(configured)
  present.delete(claudeLocal)
  assert.equal(findAgentCli({ env, exists }), local)
  present.clear()
  assert.equal(findAgentCli({ env, exists }), null)
  assert.equal(findAgentCli({ env: {}, exists }), null)
  assert.equal(findAgentCli({ env: { PATH: `/u/bin${path.delimiter}${path.delimiter}` }, exists }), null)
})

test("findAgentCli looks for claude.exe, then claude.cmd, on Windows, where a program started without a shell must be named in full", () => {
  const seen = []
  const exists = (candidate) => { seen.push(candidate); return false }
  findAgentCli({ env: { PATH: "/u/bin", HOME: "/home/me" }, exists, platform: "win32" })
  assert.deepEqual(seen.map((candidate) => path.win32.basename(candidate)), ["claude.exe", "claude.cmd", "claude.exe", "claude.exe", "claude.cmd", "claude.cmd"])
  seen.length = 0
  findAgentCli({ env: { PATH: "/u/bin", HOME: "/home/me" }, exists, platform: "linux" })
  assert.deepEqual(seen.map((candidate) => path.basename(candidate)), ["claude", "claude", "claude"])
})

test("findAgentCli defaults to the real file check", () => {
  assert.equal(findAgentCli({ env: { DESK_AGENT_CLI: "/definitely/not/here/claude", PATH: "", HOME: "/definitely/not/here" } }), null)
})

test("hostSupported is true only for claude-code", () => {
  assert.equal(hostSupported("claude-code"), true)
  for (const h of ["codex", "copilot", "", undefined]) {
    assert.equal(hostSupported(h), false)
  }
})

test("probeSignIn: subscription, reading no more than three fields", async () => {
  const spawn = fakeSpawn(status(SUB))
  const out = await probeSignIn({ cli: "/bin/claude", env: { PATH: "/bin" }, spawn })
  assert.deepEqual(out, { state: "subscription" })
  assert.deepEqual(spawn.calls[0].args, ["auth", "status"])
  assert.equal(spawn.calls[0].cmd, "/bin/claude")
})

test("probeSignIn: not signed in is no_credentials, even with a non-zero exit", async () => {
  assert.deepEqual(await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn(status({ loggedIn: false }, 1)) }), { state: "no_credentials" })
})

test("probeSignIn: a per-token method is disabled_would_bill", async () => {
  const out = await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn(status({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" })) })
  assert.deepEqual(out, { state: "disabled_would_bill" })
})

test("probeSignIn: anything unreadable is sign_in_unknown", async () => {
  const cases = [
    finish("not json"),
    finish(""),
    finish(undefined),
    finish("[1]"),
    finish("null"),
    status({ authMethod: "claude.ai", subscriptionType: "max" }),
    status({ loggedIn: "yes", authMethod: "claude.ai", subscriptionType: "max" }),
    status({ loggedIn: true, subscriptionType: "max" }),
    status({ loggedIn: true, authMethod: 7 }),
    status({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }),
    status({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "" }),
    (child) => child.emit("error", Object.assign(new Error("x"), { code: "ENOENT" })),
  ]
  for (const script of cases) {
    assert.deepEqual(await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn(script) }), { state: "sign_in_unknown" })
  }
  assert.deepEqual(await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn("throw-enoent") }), { state: "sign_in_unknown" })
})

test("probeSignIn: a hung probe times out and the exact child handle is signalled", async () => {
  const spawn = fakeSpawn(() => {})
  const out = await probeSignIn({ cli: "c", env: {}, spawn, timeoutMs: 20 })
  assert.deepEqual(out, { state: "sign_in_unknown" })
  assert.deepEqual(spawn.calls[0].child.kills, ["SIGKILL"])
})

test("probeSignIn: oversized output is sign_in_unknown", async () => {
  const out = await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn(finish("x".repeat(70000))) })
  assert.deepEqual(out, { state: "sign_in_unknown" })
})

test("billingVariableBlocks: provider switches and credentials block, harmless values do not", () => {
  const blocking = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "ANTHROPIC_ANYTHING_ELSE",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_GATEWAY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
  ]
  for (const name of blocking) {
    assert.equal(billingVariableBlocks({ [name]: "1" }), true, name)
    assert.equal(billingVariableBlocks({ [name]: "" }), false, name)
    assert.equal(billingVariableBlocks({ [name]: "0" }), false, name)
    assert.equal(billingVariableBlocks({ [name]: "false" }), false, name)
  }
  assert.equal(billingVariableBlocks({ PATH: "/bin", CLAUDE_CODE_ENTRYPOINT: "sdk-cli", AWS_REGION: "x", XANTHROPIC_A: "1" }), false)
  assert.equal(billingVariableBlocks({ ANTHROPIC_API_KEY: 1 }), false)
})

test("probeSignIn: a billing variable gives disabled_would_bill without starting anything", async () => {
  const spawn = fakeSpawn(status(SUB))
  assert.deepEqual(await probeSignIn({ cli: "c", env: { CLAUDE_CODE_OAUTH_TOKEN: "t" }, spawn }), { state: "disabled_would_bill" })
  assert.equal(spawn.calls.length, 0)
  assert.deepEqual((await probeSignIn({ cli: "c", env: { ANTHROPIC_API_KEY: "" }, spawn })).state, "subscription")
})

test("probeSignIn: the probe runs with the same allowlisted environment as the run", async () => {
  const spawn = fakeSpawn(status(SUB))
  const env = { PATH: "/p", HOME: "/h", LC_ALL: "C", XDG_STATE_HOME: "/x", CLAUDE_CONFIG_DIR: "/c", GH_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "s", DESK_FACTORY_HEADLESS: "0", CLAUDE_CODE_ENTRYPOINT: "x", HTTPS_PROXY: "p", NODE_OPTIONS: "o", ANTHROPIC_API_KEY: "" }
  await probeSignIn({ cli: "c", env, spawn })
  assert.deepEqual(spawn.calls[0].opts.env, { PATH: "/p", HOME: "/h", LC_ALL: "C", XDG_STATE_HOME: "/x", CLAUDE_CONFIG_DIR: "/c", HTTPS_PROXY: "p", DESK_FACTORY_HEADLESS: "1" })
})

test("the allowlisted environment keeps proxy and certificate settings, so a run on a proxied machine reaches its service", () => {
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    assert.equal(CHILD_ENV_ALLOW.names.includes(name), true, name)
  }
  assert.equal(CHILD_ENV_ALLOW.names.includes("NODE_OPTIONS"), false, "a variable that changes what node runs stays out")
})

test("probeSignIn: the provider must be firstParty; a missing one is unknown", async () => {
  assert.deepEqual(await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn(status({ ...SUB, apiProvider: "bedrock" })) }), { state: "disabled_would_bill" })
  assert.deepEqual(await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn(status({ ...SUB, apiProvider: undefined })) }), { state: "sign_in_unknown" })
  assert.deepEqual(await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn(status({ ...SUB, apiProvider: 3 })) }), { state: "sign_in_unknown" })
  assert.deepEqual(await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn(status({ ...SUB, apiProvider: "" })) }), { state: "sign_in_unknown" })
  assert.deepEqual(await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn(status({ ...SUB, authMethod: "Claude.ai" })) }), { state: "disabled_would_bill" })
})

test("probeSignIn reports its child to onChild and onChildExit", async () => {
  const events = []
  await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn(status(SUB)), onChild: (pid) => events.push(["s", pid]), onChildExit: (pid) => events.push(["e", pid]) })
  assert.deepEqual(events, [["s", 4000], ["e", 4000]])
})

test("the default timeouts are the named constants", async () => {
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    for (const [ms, run] of [
      [HEADLESS_TIMEOUT_MS, (spawn) => runHeadless(baseOpts({ spawn }))],
      [15000, (spawn) => probeSignIn({ cli: "c", env: {}, spawn })],
    ]) {
      const spawn = fakeSpawn(() => {})
      let done = false
      const p = run(spawn).then(() => {
        done = true
      })
      await new Promise((r) => setImmediate(r))
      mock.timers.tick(ms - 1)
      await new Promise((r) => setImmediate(r))
      assert.equal(done, false)
      mock.timers.tick(1)
      await p
      assert.equal(done, true)
    }
  } finally {
    mock.timers.reset()
  }
})

test("probeSignIn result never carries account values", async () => {
  const out = await probeSignIn({ cli: "c", env: {}, spawn: fakeSpawn(status(SUB)) })
  assert.equal(JSON.stringify(out).includes("@"), false)
  assert.deepEqual(Object.keys(out), ["state"])
})

test("runHeadless in a headless session starts nothing, not even the probe", async () => {
  for (const value of ["1", "yes"]) {
    const spawn = fakeSpawn(status(okRun))
    const out = await runHeadless(baseOpts({ env: { DESK_FACTORY_HEADLESS: value }, signIn: undefined, spawn }))
    assert.equal(out.state, "headless_session")
    assert.equal(out.cost_usd, null)
    assert.equal(spawn.calls.length, 0)
  }
})

test("a flag of empty or 0 is not a headless session", async () => {
  for (const value of ["", "0"]) {
    const spawn = fakeSpawn(status(okRun))
    const out = await runHeadless(baseOpts({ env: { DESK_FACTORY_HEADLESS: value }, spawn }))
    assert.equal(out.state, "ran")
  }
})

test("runHeadless starts the pinned argv with the headless flag, from the scratch folder", async () => {
  const spawn = fakeSpawn(status(okRun))
  const out = await runHeadless(baseOpts({ spawn }))
  assert.deepEqual(out, { state: "ran", cost_usd: 0.25, detail: null })
  assert.equal(spawn.calls.length, 1)
  const [call] = spawn.calls
  assert.equal(call.cmd, "/bin/claude")
  assert.deepEqual(call.args, HEADLESS_ARGV({ briefPaths: ["/b/one.json", "/b/two.json"], evaluationDir: "/e/job1", logDirs: ["/l/a", "/l/b"] }))
  assert.equal(call.opts.cwd, "/scratch/run")
  assert.equal(call.opts.env.DESK_FACTORY_HEADLESS, "1")
  assert.equal(call.opts.env.PATH, "/bin")
})

test("the child environment is built from the allowlist", async () => {
  const env = { PATH: "/bin", HOME: "/h", LANG: "C", LC_CTYPE: "C", GH_TOKEN: "t", HTTPS_PROXY: "p", ANTHROPIC_API_KEY: "", CLAUDE_CODE_USE_BEDROCK: "0", DESK_FACTORY_HEADLESS: "" }
  const spawn = fakeSpawn(status(okRun))
  await runHeadless(baseOpts({ env, spawn }))
  assert.deepEqual(spawn.calls[0].opts.env, { PATH: "/bin", HOME: "/h", LANG: "C", LC_CTYPE: "C", HTTPS_PROXY: "p", DESK_FACTORY_HEADLESS: "1" })
})

test("a billing variable blocks the run even when a sign-in result is passed", async () => {
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK"]) {
    for (const signIn of [undefined, { state: "subscription" }]) {
      const spawn = fakeSpawn(status(okRun))
      const out = await runHeadless(baseOpts({ env: { [name]: "k" }, signIn, spawn }))
      assert.deepEqual(out, { state: "disabled_would_bill", cost_usd: null, detail: null })
      assert.equal(spawn.calls.length, 0)
    }
  }
})

test("an unknown or malformed sign-in result is sign_in_unknown and starts nothing", async () => {
  for (const signIn of [{}, { state: "a/b" }, { state: "ran" }, "subscription"]) {
    const spawn = fakeSpawn(status(okRun))
    const out = await runHeadless(baseOpts({ signIn, spawn }))
    assert.equal(out.state, "sign_in_unknown")
    assert.equal(spawn.calls.length, 0)
  }
})

test("runHeadless probes by itself when no sign-in result is given, and starts the run on subscription", async () => {
  const spawn = fakeSpawn([status(SUB), status(okRun)])
  const out = await runHeadless(baseOpts({ signIn: undefined, spawn }))
  assert.equal(out.state, "ran")
  assert.deepEqual(spawn.calls[0].args, ["auth", "status"])
  assert.equal(spawn.calls.length, 2)
})

test("a sign-in that is not a subscription starts nothing", async () => {
  for (const state of ["no_credentials", "disabled_would_bill", "sign_in_unknown"]) {
    const spawn = fakeSpawn(status(okRun))
    const out = await runHeadless(baseOpts({ signIn: { state }, spawn }))
    assert.deepEqual(out, { state, cost_usd: null, detail: null })
    assert.equal(spawn.calls.length, 0)
  }
})

test("an unsupported host starts nothing", async () => {
  const spawn = fakeSpawn(status(okRun))
  const out = await runHeadless(baseOpts({ job: { host: "codex" }, spawn }))
  assert.equal(out.state, "unsupported_host")
  assert.equal(spawn.calls.length, 0)
})

test("a job without a host is unsupported_host and starts nothing", async () => {
  for (const job of [undefined, {}, { host: null }]) {
    const spawn = fakeSpawn(status(okRun))
    assert.equal((await runHeadless(baseOpts({ job, spawn }))).state, "unsupported_host")
    assert.equal(spawn.calls.length, 0)
  }
})

test("a missing working folder is its own code, not no_agent_cli, and starts nothing", async () => {
  for (const workDir of ["/nope", undefined]) {
    const spawn = fakeSpawn(status(okRun))
    const out = await runHeadless(baseOpts({ workDir, dirExists: (p) => p !== "/nope", spawn }))
    assert.deepEqual(out, { state: "failed", cost_usd: null, detail: "work_dir_missing" })
    assert.equal(spawn.calls.length, 0)
  }
})

test("no CLI gives no_agent_cli and starts nothing", async () => {
  const spawn = fakeSpawn(status(okRun))
  const out = await runHeadless(baseOpts({ cli: undefined, exists: () => false, spawn }))
  assert.equal(out.state, "no_agent_cli")
  assert.equal(spawn.calls.length, 0)
})

test("the CLI is found with findAgentCli when none is passed", async () => {
  const spawn = fakeSpawn(status(okRun))
  const out = await runHeadless(baseOpts({ cli: undefined, exists: (p) => p === at("/bin", CLI_NAME), spawn }))
  assert.equal(out.state, "ran")
  assert.equal(spawn.calls[0].cmd, at("/bin", CLI_NAME))
})

test("a non-zero exit is failed and stderr text is never returned", async () => {
  const out = await runHeadless(baseOpts({ spawn: fakeSpawn(finish("", 1)) }))
  assert.equal(out.state, "failed")
  assert.equal(out.cost_usd, null)
  assert.equal(JSON.stringify(out).includes("secret"), false)
})

test("an output with total_cost_usd returns it; without it the cost is null, not zero", async () => {
  assert.equal((await runHeadless(baseOpts({ spawn: fakeSpawn(status(okRun)) }))).cost_usd, 0.25)
  const out = await runHeadless(baseOpts({ spawn: fakeSpawn(status({ type: "result", subtype: "success", is_error: false })) }))
  assert.equal(out.state, "ran")
  assert.equal(out.cost_usd, null)
  const bad = await runHeadless(baseOpts({ spawn: fakeSpawn(status({ subtype: "success", is_error: false, total_cost_usd: "1" })) }))
  assert.equal(bad.cost_usd, null)
  const neg = await runHeadless(baseOpts({ spawn: fakeSpawn(status({ subtype: "success", is_error: false, total_cost_usd: -1 })) }))
  assert.equal(neg.cost_usd, null)
})

test("is_error with a budget subtype gives budget_exceeded and keeps the cost", async () => {
  const out = await runHeadless(baseOpts({ spawn: fakeSpawn(status({ is_error: true, subtype: "error_max_budget_usd", total_cost_usd: 1.02 }, 1)) }))
  assert.equal(out.state, "budget_exceeded")
  assert.equal(out.cost_usd, 1.02)
})

test("the budget subtype is detected whether or not is_error is set", async () => {
  const out = await runHeadless(baseOpts({ spawn: fakeSpawn(status({ type: "result", subtype: "error_max_budget_usd", is_error: false, total_cost_usd: 1.01 })) }))
  assert.deepEqual(out, { state: "budget_exceeded", cost_usd: 1.01, detail: null })
  const bare = await runHeadless(baseOpts({ spawn: fakeSpawn(status({ subtype: "error_max_budget_usd" })) }))
  assert.equal(bare.state, "budget_exceeded")
})

test("a run the subscription's usage limit ended is quota_reached, by its status or its message, and keeps the cost", async () => {
  const limited = [
    { is_error: true, subtype: "success", api_error_status: 429, result: "Request rejected (429)", total_cost_usd: 0.1 },
    { is_error: true, subtype: "success", result: "You've hit your session limit \u00b7 resets 3:45pm", total_cost_usd: 0.1 },
    { is_error: true, subtype: "success", api_error_status: null, result: "You\u2019ve hit your weekly limit", total_cost_usd: 0.1 },
  ]
  for (const output of limited) assert.deepEqual(await runHeadless(baseOpts({ spawn: fakeSpawn(status(output, 1)) })), { state: "quota_reached", cost_usd: 0.1, detail: null })
  const others = [{ is_error: true, api_error_status: 500 }, { is_error: true, result: "The task mentions a rate limit" }]
  for (const output of others) assert.equal((await runHeadless(baseOpts({ spawn: fakeSpawn(status(output, 1)) }))).detail, "agent_error")
  const answered = await runHeadless(baseOpts({ spawn: fakeSpawn(status({ ...okRun, result: "You've hit your session limit" })) }))
  assert.equal(answered.state, "ran", "an answer that only says so is an answer")
})

test("an error with no model turn is told apart by the CLI's own numbers", async () => {
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const detail = async (output) => (await runHeadless(baseOpts({ spawn: fakeSpawn(status({ is_error: true, subtype: "success", ...output }, 1)) }))).detail
  // As Claude Code 2.1.355 answers with no network, and with a sign-in the service refuses.
  assert.equal(await detail({ num_turns: 1, api_error_status: null, usage }), "no_model_turn")
  assert.equal(await detail({ num_turns: 1, api_error_status: 401, usage }), "no_model_turn")
  assert.equal(await detail({ num_turns: 0 }), "no_model_turn")
  assert.equal(await detail({ num_turns: 4, usage: { ...usage, output_tokens: 12 } }), "agent_error", "the model worked before the error")
  assert.equal(await detail({ num_turns: 1, usage: { ...usage, input_tokens: 9 } }), "agent_error")
  assert.equal(await detail({ num_turns: 1 }), "agent_error", "with no usage reported nothing is known")
})

test("only a failure before the model worked is one that never reached it", () => {
  for (const detail of ["work_dir_missing", "callback_failed", "spawn_error", "no_model_turn"]) assert.equal(neverReachedModel({ state: "failed", detail }), true)
  for (const run of [{ state: "failed", detail: "agent_error" }, { state: "failed", detail: "output_unparsable" }, { state: "timeout", detail: null }, { state: "ran", detail: null }]) assert.equal(neverReachedModel(run), false)
})

test("ran only on a positive success; every other shape is failed with a stable detail", async () => {
  const cases = [
    [status({ is_error: true, subtype: "error_during_execution" }), "agent_error"],
    [status({ is_error: true }), "agent_error"],
    [status({}), "output_unexpected"],
    [status({ error: "x" }), "output_unexpected"],
    [status({ type: "result", subtype: "error_max_turns" }), "output_unexpected"],
    [status({ is_error: "true", subtype: "success" }), "output_unexpected"],
    [status({ is_error: false }), "output_unexpected"],
    [status({ subtype: "success" }), "output_unexpected"],
    [status({ is_error: false, subtype: 7 }), "output_unexpected"],
    [finish("garbage"), "output_unparsable"],
    [finish("[1]"), "output_unparsable"],
    [finish("null"), "output_unparsable"],
    [finish(undefined), "output_unparsable"],
  ]
  for (const [script, detail] of cases) {
    const out = await runHeadless(baseOpts({ spawn: fakeSpawn(script) }))
    assert.deepEqual([out.state, out.detail], ["failed", detail])
  }
})

test("a run past the wall-clock cap is stopped through the exact child handle", async () => {
  const spawn = fakeSpawn(() => {})
  const out = await runHeadless(baseOpts({ spawn, timeoutMs: 20 }))
  assert.equal(out.state, "timeout")
  assert.deepEqual(spawn.calls[0].child.kills, ["SIGKILL"])
})

test("a spawn error ENOENT gives no_agent_cli; another error gives failed", async () => {
  assert.equal((await runHeadless(baseOpts({ spawn: fakeSpawn("throw-enoent") }))).state, "no_agent_cli")
  assert.equal((await runHeadless(baseOpts({ spawn: fakeSpawn("throw-other") }))).state, "failed")
  const asEvent = (code) => (child) => child.emit("error", Object.assign(new Error("x"), { code }))
  assert.equal((await runHeadless(baseOpts({ spawn: fakeSpawn(asEvent("ENOENT")) }))).state, "no_agent_cli")
  assert.equal((await runHeadless(baseOpts({ spawn: fakeSpawn(asEvent("EPERM")) }))).state, "failed")
})

test("stdout beyond 1 MiB is discarded, not buffered", async () => {
  const spawn = fakeSpawn((child) => {
    child.stdout.emit("data", Buffer.alloc(1024 * 1024 + 1, 97))
    child.stdout.emit("data", Buffer.from(JSON.stringify(okRun)))
    child.emit("close", 0, null)
  })
  const out = await runHeadless(baseOpts({ spawn }))
  assert.equal(out.state, "failed")
  assert.equal(out.cost_usd, null)
  assert.equal(out.detail, "output_too_large")
})

test("the child's PID is reported to onChild and onChildExit fires once at the end", async () => {
  const events = []
  const spawn = fakeSpawn(status(okRun))
  await runHeadless(baseOpts({ spawn, onChild: (pid) => events.push(["start", pid]), onChildExit: (pid) => events.push(["exit", pid]) }))
  assert.deepEqual(events, [["start", 4000], ["exit", 4000]])
})

test("onChildExit fires on timeout and on a spawn error, once each", async () => {
  const events = []
  await runHeadless(baseOpts({ spawn: fakeSpawn(() => {}), timeoutMs: 20, onChildExit: (pid) => events.push(pid) }))
  assert.deepEqual(events, [4000])
  const again = []
  const spawn = fakeSpawn((child) => {
    child.emit("error", Object.assign(new Error("x"), { code: "EPERM" }))
    child.emit("close", 1, null)
  })
  await runHeadless(baseOpts({ spawn, onChildExit: (pid) => again.push(pid) }))
  assert.deepEqual(again.length, 1)
})

test("a child with no PID is not reported", async () => {
  const events = []
  const spawn = fakeSpawn(status(okRun))
  const wrapped = (...a) => {
    const c = spawn(...a)
    delete c.pid
    return c
  }
  await runHeadless(baseOpts({ spawn: wrapped, onChild: () => events.push("start"), onChildExit: () => events.push("exit") }))
  assert.deepEqual(events, [])
})

test("the module never looks processes up by name", async () => {
  const { readFileSync } = await import("node:fs")
  const src = readFileSync(new URL("../../../../../plugins/desk/mcp/src/factory/headless.js", import.meta.url), "utf8")
  assert.equal(/pkill|killall|pgrep/.test(src), false)
  assert.equal(/process\.kill/.test(src), false)
})

test("a non-zero exit with output that reports no error is still failed, with the cost kept", async () => {
  const out = await runHeadless(baseOpts({ spawn: fakeSpawn(status(okRun, 2)) }))
  assert.deepEqual(out, { state: "failed", cost_usd: 0.25, detail: "exit_nonzero" })
})

test("a throwing onChild stops the exact child, returns failed and leaves nothing running", async () => {
  const spawn = fakeSpawn(() => {})
  const out = await runHeadless(baseOpts({ spawn, timeoutMs: 5000, onChild: () => { throw new Error("disk full") } }))
  assert.deepEqual(out, { state: "failed", cost_usd: null, detail: "callback_failed" })
  assert.deepEqual(spawn.calls[0].child.kills, ["SIGKILL"])
  assert.deepEqual(spawn.calls[0].child.destroyed, ["stdout", "stderr"])
})

test("a throwing onChildExit cannot change the outcome or escape", async () => {
  const out = await runHeadless(baseOpts({ spawn: fakeSpawn(status(okRun)), onChild: () => {}, onChildExit: () => { throw new Error("x") } }))
  assert.equal(out.state, "ran")
  const late = await runHeadless(baseOpts({ spawn: fakeSpawn(() => {}), timeoutMs: 20, onChildExit: () => { throw new Error("x") } }))
  assert.equal(late.state, "timeout")
})

test("an exit without a close settles after a short wait and keeps the output and cost", async () => {
  const spawn = fakeSpawn((child) => {
    child.stdout.emit("data", Buffer.from(JSON.stringify(okRun)))
    child.emit("exit", 0, null)
  })
  const out = await runHeadless(baseOpts({ spawn, graceMs: 20, timeoutMs: 5000 }))
  assert.deepEqual(out, { state: "ran", cost_usd: 0.25, detail: null })
  assert.deepEqual(spawn.calls[0].child.destroyed, ["stdout", "stderr"])
})

test("output that arrives after exit but before close is kept", async () => {
  const spawn = fakeSpawn((child) => {
    child.emit("exit", 0, null)
    child.stdout.emit("data", Buffer.from(JSON.stringify(okRun)))
    child.emit("close", 0, null)
  })
  assert.equal((await runHeadless(baseOpts({ spawn, graceMs: 5000 }))).cost_usd, 0.25)
})

test("an exit by signal is failed", async () => {
  const spawn = fakeSpawn((child) => {
    child.stdout.emit("data", Buffer.from(JSON.stringify(okRun)))
    child.emit("exit", null, "SIGTERM")
  })
  const out = await runHeadless(baseOpts({ spawn, graceMs: 20 }))
  assert.deepEqual([out.state, out.detail], ["failed", "exit_nonzero"])
})

test("the streams are released on timeout, error and normal end", async () => {
  const spawn = fakeSpawn([() => {}, finish(JSON.stringify(okRun)), (c) => c.emit("error", new Error("x"))])
  await runHeadless(baseOpts({ spawn, timeoutMs: 20 }))
  await runHeadless(baseOpts({ spawn }))
  await runHeadless(baseOpts({ spawn }))
  for (const call of spawn.calls) {
    assert.deepEqual(call.child.destroyed, ["stdout", "stderr"])
  }
})

test("findAgentCli's default check accepts an executable file and refuses a folder or a plain file", { skip: process.platform === "win32" ? "Windows has no execute permission bit: fs.access X_OK succeeds for any file, so a plain file cannot be refused" : false }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "headless-cli-"))
  try {
    for (const name of ["dir", "plain", "exe"]) {
      mkdirSync(path.join(root, name))
    }
    mkdirSync(path.join(root, "dir", "claude"))
    writeFileSync(path.join(root, "plain", "claude"), "x")
    chmodSync(path.join(root, "plain", "claude"), 0o644)
    writeFileSync(path.join(root, "exe", "claude"), "x")
    chmodSync(path.join(root, "exe", "claude"), 0o755)
    const env = (dirs) => ({ PATH: dirs.map((d) => path.join(root, d)).join(path.delimiter), HOME: path.join(root, "nohome") })
    assert.equal(findAgentCli({ env: env(["dir", "plain"]) }), null)
    assert.equal(findAgentCli({ env: env(["dir", "plain", "exe"]) }), path.join(root, "exe", "claude"))
  } finally {
    removeTreeSync(root)
  }
})

test("the default working-folder check accepts a folder and refuses a missing path or a file", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "headless-wd-"))
  try {
    writeFileSync(path.join(root, "f"), "x")
    for (const [workDir, expected] of [[root, "ran"], [path.join(root, "missing"), "failed"], [path.join(root, "f"), "failed"]]) {
      const out = await runHeadless({ ...baseOpts({ spawn: fakeSpawn(status(okRun)) }), dirExists: undefined, workDir })
      assert.equal(out.state, expected)
    }
  } finally {
    removeTreeSync(root)
  }
})

test("non-string environment values are not passed to the child", async () => {
  const spawn = fakeSpawn(status(okRun))
  await runHeadless(baseOpts({ env: { PATH: "/bin", HOME: 5, LANG: undefined }, spawn }))
  assert.deepEqual(spawn.calls[0].opts.env, { PATH: "/bin", DESK_FACTORY_HEADLESS: "1" })
})

// Windows behavior, exercised on any host through the platform, home-folder and file-reading seams.
const j = (...parts) => path.win32.join(...parts)
const NPM = j("/npm")
const SHIM = j(NPM, "claude.cmd")
const PKG = j(NPM, "node_modules", "@anthropic-ai", "claude-code")
const manifestReader = (files) => (file) => {
  if (!(file in files)) {
    throw Object.assign(new Error("missing"), { code: "ENOENT" })
  }
  return files[file]
}
const pkgWith = (bin) => ({ [j(PKG, "package.json")]: JSON.stringify(bin === undefined ? {} : { bin }) })

test("findAgentCli on Windows searches the user profile when HOME is unset, and the operating system's home as a last resort", () => {
  const winEnv = { PATH: "", USERPROFILE: "C:\\Users\\me" }
  const profileExe = j("C:\\Users\\me", ".local", "bin", "claude.exe")
  assert.equal(findAgentCli({ env: winEnv, platform: "win32", exists: (p) => p === profileExe }), profileExe)
  const configured = j("C:\\cfg", "local", "claude.exe")
  assert.equal(findAgentCli({ env: { ...winEnv, CLAUDE_CONFIG_DIR: "C:\\cfg" }, platform: "win32", exists: (p) => p === configured }), configured)
  const osHome = j("/os/home", ".claude", "local", "claude.exe")
  assert.equal(findAgentCli({ env: { PATH: "" }, platform: "win32", homedir: () => "/os/home", exists: (p) => p === osHome }), osHome)
  assert.equal(findAgentCli({ env: { PATH: "", HOME: "/h", USERPROFILE: "/u" }, platform: "win32", homedir: () => "/os/home", exists: (p) => p === j("/h", ".local", "bin", "claude.exe") }), j("/h", ".local", "bin", "claude.exe"), "HOME wins when it is set")
  assert.equal(findAgentCli({ env: { PATH: "", USERPROFILE: "" }, platform: "win32", homedir: () => "", exists: () => true }), null, "no home at all searches only PATH")
})

test("findAgentCli off Windows still reads only HOME", () => {
  const exists = () => true
  assert.equal(findAgentCli({ env: { PATH: "", USERPROFILE: "/u" }, platform: "linux", homedir: () => "/os/home", exists }), null)
})

test("findAgentCli on Windows finds an npm claude.cmd whose program it can start, and skips one it cannot", () => {
  const readFile = manifestReader(pkgWith("cli.js"))
  const env = { PATH: NPM }
  assert.equal(findAgentCli({ env, platform: "win32", readFile, exists: (p) => p === SHIM }), SHIM)
  assert.equal(findAgentCli({ env, platform: "win32", readFile: manifestReader({}), exists: (p) => p === SHIM }), null, "a shim whose package is missing is not offered")
  const exe = j(NPM, "claude.exe")
  assert.equal(findAgentCli({ env, platform: "win32", readFile, exists: (p) => p === SHIM || p === exe }), exe, "claude.exe wins over claude.cmd in the same folder")
  assert.equal(findAgentCli({ env: { DESK_AGENT_CLI: SHIM, PATH: "" }, platform: "win32", readFile, exists: (p) => p === SHIM }), SHIM, "an explicit shim is accepted when it resolves")
  assert.equal(findAgentCli({ env: { DESK_AGENT_CLI: SHIM, PATH: "" }, platform: "win32", readFile: manifestReader({}), exists: (p) => p === SHIM }), null)
  assert.equal(findAgentCli({ env, platform: "linux", readFile, exists: (p) => p === SHIM }), null, "off Windows no .cmd is looked for")
})

test("resolveLaunch starts .js, .mjs and .cjs bins through Node, takes only the claude key of a bin object, and refuses a bin outside the package", () => {
  const node = "/node/bin/node"
  for (const name of ["cli.js", "cli.mjs", "cli.cjs"]) {
    assert.deepEqual(resolveLaunch({ cli: SHIM, platform: "win32", execPath: node, readFile: manifestReader(pkgWith(name)) }), { cmd: node, prefix: [j(PKG, name)] }, name)
  }
  assert.equal(resolveLaunch({ cli: SHIM, platform: "win32", execPath: node, readFile: manifestReader(pkgWith({ other: "other.js" })) }), null, "a bin object without a claude key")
  for (const bin of ["../../x", "../x.js", "bin/../../x.exe", "..", "."]) {
    assert.equal(resolveLaunch({ cli: SHIM, platform: "win32", execPath: node, readFile: manifestReader(pkgWith(bin)) }), null, bin)
  }
  // Windows spelling is read as Windows on any host: backslashes and drive letters cannot climb out either.
  for (const bin of ["..\\..\\x.exe", "bin\\..\\..\\x.js", "C:\\x.exe", "C:x.exe", "\\\\server\\share\\x.exe"]) {
    assert.equal(resolveLaunch({ cli: SHIM, platform: "win32", execPath: node, readFile: manifestReader(pkgWith(bin)) }), null, bin)
  }
  assert.deepEqual(resolveLaunch({ cli: SHIM, platform: "win32", execPath: node, readFile: manifestReader(pkgWith("bin\\..\\cli.js")) }), { cmd: node, prefix: [j(PKG, "cli.js")] }, "a backslash path that stays inside is fine")
  assert.deepEqual(resolveLaunch({ cli: "C:\\npm\\claude.cmd", platform: "win32", execPath: node, readFile: manifestReader({ "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\package.json": JSON.stringify({ bin: "cli.js" }) }) }), { cmd: node, prefix: ["C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"] }, "a drive-letter shim")
  assert.deepEqual(resolveLaunch({ cli: SHIM, platform: "win32", execPath: node, readFile: manifestReader(pkgWith("bin/../cli.js")) }), { cmd: node, prefix: [j(PKG, "cli.js")] }, "a path that stays inside is fine")
})

test("resolveLaunch never runs a .cmd: it starts the program the npm package names, directly", () => {
  const node = "/node/bin/node"
  assert.deepEqual(resolveLaunch({ cli: "/bin/claude", platform: "win32" }), { cmd: "/bin/claude", prefix: [] })
  assert.deepEqual(resolveLaunch({ cli: SHIM, platform: "linux" }), { cmd: SHIM, prefix: [] }, "off Windows the path is used as given")
  assert.deepEqual(resolveLaunch({ cli: SHIM, platform: "win32", execPath: node, readFile: manifestReader(pkgWith("cli.js")) }), { cmd: node, prefix: [j(PKG, "cli.js")] })
  assert.deepEqual(resolveLaunch({ cli: SHIM, platform: "win32", execPath: node, readFile: manifestReader(pkgWith({ claude: "bin/claude.exe" })) }), { cmd: j(PKG, "bin", "claude.exe"), prefix: [] })
  assert.equal(resolveLaunch({ cli: SHIM, platform: "win32", readFile: manifestReader({}) }), null, "no package")
  assert.equal(resolveLaunch({ cli: SHIM, platform: "win32", readFile: () => "not json" }), null, "unreadable manifest")
  assert.equal(resolveLaunch({ cli: SHIM, platform: "win32", readFile: manifestReader(pkgWith(undefined)) }), null, "no bin field")
  assert.equal(resolveLaunch({ cli: SHIM, platform: "win32", readFile: manifestReader(pkgWith("")) }), null, "empty bin")
  assert.equal(resolveLaunch({ cli: SHIM, platform: "win32", readFile: manifestReader(pkgWith("bin/other.CMD")) }), null, "a bin that is itself a shim is refused")
  assert.equal(resolveLaunch({ cli: j(NPM, "claude.BAT"), platform: "win32", readFile: manifestReader({}) }), null, ".bat is treated like .cmd")
})

test("resolveLaunch's default platform is this process's", () => {
  assert.deepEqual(resolveLaunch({ cli: "/bin/claude" }), { cmd: "/bin/claude", prefix: [] })
})

test("resolveLaunch's default readers use the real file system and this process's Node", { skip: process.platform !== "win32" ? "resolveLaunch reads a folder in Windows spelling, so only Windows can point it at a real one" : false }, () => {
  assert.deepEqual(resolveLaunch({ cli: "/bin/claude" }), { cmd: "/bin/claude", prefix: [] })
  const root = mkdtempSync(path.join(os.tmpdir(), "desk-launch-"))
  try {
    mkdirSync(path.join(root, "node_modules", "@anthropic-ai", "claude-code"), { recursive: true })
    writeFileSync(path.join(root, "node_modules", "@anthropic-ai", "claude-code", "package.json"), JSON.stringify({ bin: { claude: "cli.js" } }))
    const out = resolveLaunch({ cli: path.join(root, "claude.cmd"), platform: "win32" })
    assert.equal(out.cmd, process.execPath)
    assert.deepEqual(out.prefix, [path.join(root, "node_modules", "@anthropic-ai", "claude-code", "cli.js")])
  } finally {
    removeTreeSync(root)
  }
})

test("on Windows the run and the sign-in probe start an npm claude.cmd's program, never the .cmd, and carry no shell", async () => {
  const node = "/node/bin/node"
  const seams = { platform: "win32", execPath: node, readFile: manifestReader(pkgWith("cli.js")) }
  const target = j(PKG, "cli.js")
  const probe = fakeSpawn(status(SUB))
  assert.equal((await probeSignIn({ cli: SHIM, env: { PATH: "" }, spawn: probe, ...seams })).state, "subscription")
  assert.equal(probe.calls[0].cmd, node)
  assert.deepEqual(probe.calls[0].args, [target, "auth", "status"])
  assert.equal("shell" in probe.calls[0].opts, false)
  const spawn = fakeSpawn(status(okRun))
  const out = await runHeadless(baseOpts({ cli: SHIM, spawn, ...seams }))
  assert.equal(out.state, "ran")
  assert.equal(spawn.calls[0].cmd, node)
  assert.equal(spawn.calls[0].args[0], target)
  assert.equal(spawn.calls[0].args[1], "-p")
  assert.equal("shell" in spawn.calls[0].opts, false)
})

test("on Windows a .cmd whose program cannot be found starts nothing", async () => {
  const seams = { platform: "win32", readFile: manifestReader({}) }
  const spawn = fakeSpawn(status(SUB))
  assert.equal((await probeSignIn({ cli: SHIM, env: { PATH: "" }, spawn, ...seams })).state, "sign_in_unknown")
  assert.equal((await runHeadless(baseOpts({ cli: SHIM, spawn, ...seams }))).state, "no_agent_cli")
  assert.equal(spawn.calls.length, 0)
})

test("runHeadless finds the CLI through the Windows seams: user profile, and an npm claude.cmd", async () => {
  const node = "/node/bin/node"
  const spawn = fakeSpawn(status(okRun))
  const out = await runHeadless(baseOpts({
    cli: undefined,
    env: { PATH: NPM },
    platform: "win32",
    homedir: () => "/os/home",
    execPath: node,
    readFile: manifestReader(pkgWith("cli.js")),
    exists: (p) => p === SHIM,
    spawn,
  }))
  assert.equal(out.state, "ran")
  assert.equal(spawn.calls[0].cmd, node)
})
