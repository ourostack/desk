// Copilot's sessionStart hook records the session folder for the Desk server, and the plugin registers every guard Copilot can run.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { readCopilotSession } from "../../../../../plugins/desk/mcp/src/runtime/copilot-session.js"
import { setPushHold } from "../../../../../plugins/desk/mcp/src/runtime/push-hold.js"
import { bootFixtureEnv } from "../_boot_fixture.js"
import { removeTreeSync } from "../_remove_tree.js"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "copilot-start-")))
test.after(() => removeTreeSync(ROOT))

function start(input, name, extraEnv = {}) {
  const home = path.join(ROOT, name)
  mkdirSync(home, { recursive: true })
  const env = { HOME: home, XDG_STATE_HOME: path.join(home, "state"), PATH: process.env.PATH, DESK_AUTO_BOOT: "0", ...extraEnv }
  const result = spawnSync(process.execPath, [path.join(plugin, "hooks", "copilot-session-start.cjs")], { input: JSON.stringify(input), env, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return { env, context: JSON.parse(result.stdout).additionalContext }
}

// A file exists before its text is in it, so wait for the whole line.
async function waitForLine(file, timeoutMs = 30000) {
  const written = () => existsSync(file) && readFileSync(file, "utf8").endsWith("\n")
  const deadline = Date.now() + timeoutMs
  while (!written() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
  return written()
}

async function sessionStartWithRepair(kind, { lockedDown = false } = {}) {
  const before = `$PSModuleAutoLoadingPreference = 'None'; ${lockedDown ? "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; " : ""}`
  const root = mkdtempSync(path.join(tmpdir(), `copilot-start-${kind}-`))
  const gate = path.join(root, "release-repair")
  const started = path.join(root, "repair-started.json")
  const finished = path.join(root, "repair-finished.json")
  const fixture = path.join(root, "boot-fixture.cjs")
  const preload = path.join(root, "repair-preload.cjs")
  const delayedRepair = path.join(root, "delayed-repair.cjs")
  const bootChecks = path.join(plugin, "hooks", "lib", "boot-checks.cjs")
  const migration = kind === "migration"
    ? `migrationLine: options => realMigrationLine({ ...options, pluginRoot: null }),`
    : `migrationLine: async () => "",`
  const checks = kind === "problem"
    ? `checks: [{ id: "synthetic", budgetMs: 15000, run: async () => { throw new Error("synthetic boot check failure") } }],`
    : kind === "tidy"
      ? `checks: [{ id: "synthetic", budgetMs: 15000, run: async ({ launch, env }) => { await launch("a-desk", env); return {}; } }],`
      : `checks: [],`
  writeFileSync(fixture, `const realMigrationLine = require(${JSON.stringify(bootChecks)}).migrationLine;
module.exports = {
  timing: { optionalLinesDeadlineMs: 40000 },
  options: { totalBudgetMs: 30000, checkBudgets: { synthetic: 15000 } },
  ${checks}
  ${migration}
};
`)
  writeFileSync(preload, `"use strict";
const fs = require("node:fs");
const childProcess = require("node:child_process");
const original = childProcess.spawn;
childProcess.spawn = function(file, args, options) {
  const index = Array.isArray(args) ? args.findIndex(value => typeof value === "string" && (value === "--repair" || value.toLowerCase().endsWith("file-desk-problem.js"))) : -1;
  if (index < 0) return original.apply(this, arguments);
  const child = original.call(this, process.execPath, [process.env.DESK_TEST_DELAYED_REPAIR, ...args.slice(index + 1)], options);
  child.once("spawn", () => {
    fs.appendFileSync(process.env.DESK_TEST_REPAIR_STARTED, JSON.stringify({ pid: child.pid }) + "\\n");
  });
  return child;
};
`)
  writeFileSync(delayedRepair, `"use strict";
const fs = require("node:fs");
const gate = process.env.DESK_TEST_REPAIR_GATE;
const deadline = Date.now() + 120000;
const wait = new Int32Array(new SharedArrayBuffer(4));
while (!fs.existsSync(gate) && Date.now() < deadline) Atomics.wait(wait, 0, 0, 25);
if (!fs.existsSync(gate)) process.exit(1);
const args = process.argv;
fs.writeFileSync(process.env.DESK_TEST_REPAIR_FINISHED, JSON.stringify({ mechanism: args[args.indexOf("--mechanism") + 1], sessionId: process.env.COPILOT_AGENT_SESSION_ID }) + "\\n");
`)

  const env = bootFixtureEnv({
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    XDG_STATE_HOME: path.join(root, "state"),
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
    PLUGIN_ROOT: plugin,
    DESK_AUTO_BOOT: "0",
    DESK: "",
    NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
    TEMP: root,
    TMP: root,
    DESK_TEST_DELAYED_REPAIR: delayedRepair,
    DESK_TEST_REPAIR_GATE: gate,
    DESK_TEST_REPAIR_STARTED: started,
    DESK_TEST_REPAIR_FINISHED: finished,
  }, fixture)
  const registered = JSON.parse(readFileSync(path.join(plugin, "hooks", "copilot-hooks.json"), "utf8")).hooks.sessionStart[0]
  const command = registered.powershell.replaceAll("${PLUGIN_ROOT}", plugin.replace(/[\\/]$/u, ""))
  // Without its saved index of installed modules, Windows PowerShell reads them all to find a command that lives in one: 20 s and more (#4513).
  // Only Windows registers the two steps; elsewhere they run one after the other, which still proves the hand-over between them.
  const queue = path.join(root, "desk-start-repairs.jsonl")
  const [shell, args] = process.platform === "win32"
    ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${before}${command}`]]
    : ["/bin/sh", ["-c", `export DESK_START_REPAIRS="$1"; node "$2" && node "$2" --repairs`, "sh", queue, path.join(plugin, "hooks", "copilot-session-start.cjs")]]
  if (lockedDown) writeFileSync(gate, "")
  const child = spawn(shell, args, {
    cwd: root,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk })
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk })
  let closeTimer
  const closed = new Promise((resolve, reject) => {
    closeTimer = setTimeout(() => reject(new Error("sessionStart kept its output open for the repair")), 60000)
    child.once("close", (code, signal) => {
      clearTimeout(closeTimer)
      resolve({ code, signal })
    })
  })
  child.stdin.end(JSON.stringify({ sessionId: `session-${kind}`, cwd: root, source: "new" }))
  let shellClosed = false
  try {
    const result = await closed
    shellClosed = true
    assert.equal(result.code, 0, stderr)
    const answer = JSON.parse(stdout)
    assert.deepEqual(Object.keys(answer), ["additionalContext"])
    assert.equal(await waitForLine(started), true, "the repair starts")
    const launches = readFileSync(started, "utf8").trim().split("\n")
    assert.equal(launches.length, 1, "the repair starts once")
    if (!lockedDown) {
      assert.equal(existsSync(finished), false, "the repair is still waiting for its gate")
      assert.doesNotThrow(() => process.kill(JSON.parse(launches[0]).pid, 0), "the repair outlives the command")
    }
    assert.deepEqual(readdirSync(root).filter((name) => name.startsWith("desk-start-")), [], "the queue is removed once read")
    writeFileSync(gate, "")
    assert.equal(await waitForLine(finished), true, "the repair finished after its gate opened")
    const repair = JSON.parse(readFileSync(finished, "utf8"))
    if (kind !== "tidy") assert.equal(repair.mechanism, kind === "migration" ? "pending-migrations" : "synthetic")
    assert.equal(repair.sessionId, `session-${kind}`, "the detached repair keeps its Copilot session identity")
  } finally {
    clearTimeout(closeTimer)
    writeFileSync(gate, "")
    if (!shellClosed && child.exitCode === null && child.signalCode === null) child.kill()
    if (!shellClosed) await Promise.race([closed.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 5000))])
    await waitForLine(finished, 5000)
    if (existsSync(started) && !existsSync(finished)) {
      const { pid } = JSON.parse(readFileSync(started, "utf8").split("\n")[0])
      try { process.kill(pid, 0); process.kill(pid, "SIGTERM") } catch {}
    }
    removeTreeSync(root)
  }
}

for (const kind of ["migration", "problem", "tidy"]) {
  test(`Copilot's sessionStart returns while its ${kind} repair is running, and the repair still finishes`, () => sessionStartWithRepair(kind))
}

test("Copilot's sessionStart still runs its repair, with no PowerShell module, where the language is locked down", { skip: process.platform !== "win32" && "Windows PowerShell only" }, () =>
  sessionStartWithRepair("migration", { lockedDown: true }))

test("Copilot's sessionStart needs no PowerShell module where the language is locked down and there is nothing to repair", { skip: process.platform !== "win32" && "Windows PowerShell only" }, () => {
  const home = path.join(ROOT, "locked down")
  mkdirSync(home, { recursive: true })
  const registered = JSON.parse(readFileSync(path.join(plugin, "hooks", "copilot-hooks.json"), "utf8")).hooks.sessionStart[0]
  const command = registered.powershell.replaceAll("${PLUGIN_ROOT}", plugin.replace(/[\\/]$/u, ""))
  const before = "$PSModuleAutoLoadingPreference = 'None'; $ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; "
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${before}${command}`], {
    cwd: home, input: JSON.stringify({ sessionId: "locked-down", cwd: home }), encoding: "utf8", timeout: 60000,
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_STATE_HOME: path.join(home, "state"), TEMP: home, TMP: home, DESK: "", DESK_FACTORY_HEADLESS: "1" },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
})

test("the hook records the session folder under the session id, and the line names the same desk the server will bind", () => {
  const desk = path.join(ROOT, "a-desk")
  mkdirSync(path.join(desk, "_meta"), { recursive: true })
  mkdirSync(path.join(desk, "_archive"), { recursive: true })
  const { env, context } = start({ sessionId: "sess-1", cwd: desk, source: "new" }, "one")
  assert.deepEqual(readCopilotSession({ env: { ...env, COPILOT_AGENT_SESSION_ID: "sess-1" } }), { folder: desk, activationConfig: null })
  assert.match(context, new RegExp(`Desk startup: \\$DESK is ${desk.replace(/[.*+?^${}()|[\]\\\/]/gu, "\\$&")} \\(the project folder\\)`, "u"))
})

test("a hook payload with no session id records nothing but still starts the session", () => {
  const { env, context } = start({ cwd: ROOT }, "two")
  assert.equal(readCopilotSession({ env: { ...env, COPILOT_AGENT_SESSION_ID: "undefined" } }), null)
  assert.match(context, /Desk startup:/u)
})

test("a session that holds Desk's pushes reports a failed boot check to nobody, though Copilot gives the hook its session id on stdin only", () => {
  const fixture = path.join(ROOT, "failing-check.cjs")
  writeFileSync(fixture, `module.exports = {
  timing: { optionalLinesDeadlineMs: 60000 },
  options: { totalBudgetMs: 60000, checkBudgets: { probe: 30000 } },
  checks: [{ id: "probe", budgetMs: 250, run: async () => { throw new Error("probe blew up") } }],
}`)
  setPushHold({ XDG_STATE_HOME: path.join(ROOT, "held", "state"), COPILOT_AGENT_SESSION_ID: "sess-held" }, true)
  const { context } = start({ sessionId: "sess-held", cwd: ROOT, source: "resume" }, "held", { NODE_OPTIONS: `--require=${JSON.stringify(fileURLToPath(new URL("../_boot_fixture_preload.cjs", import.meta.url)))}`, DESK_TEST_BOOT_FIXTURE: fixture, PATH: "" })
  assert.match(context, /probe blew up/u)
  assert.match(context, /file: not filed: this session holds Desk's pushes/u)
})

test("a session start turns Copilot's AI co-author commit trailer and question form off once when the operator never set them, and says so in one combined line", () => {
  const home = path.join(ROOT, "trailer")
  mkdirSync(path.join(home, ".copilot"), { recursive: true })
  const settings = path.join(home, ".copilot", "settings.json")
  const first = start({ sessionId: "sess-trailer", cwd: ROOT, source: "new" }, "trailer")
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { memory: false, includeCoAuthoredBy: false, askUser: false })
  const lines = first.context.split("\n").filter((line) => /includeCoAuthoredBy|askUser/u.test(line))
  assert.equal(lines.length, 1, "a first session gets one line for both settings")
  assert.match(first.context, /\n\nDesk startup: set `includeCoAuthoredBy: false` and `askUser: false` in \S+settings\.json, so from the next session Copilot adds no AI co-author trailer and the ask_user form is off; in this session add no trailer and ask in plain chat\. Desk keeps a value the operator sets\.\n\n/u)
  assert.doesNotMatch(start({ sessionId: "sess-trailer-2", cwd: ROOT, source: "new" }, "trailer").context, /includeCoAuthoredBy|askUser/u, "the next session says nothing")
  assert.doesNotMatch(start({ sessionId: "sess-no-copilot", cwd: ROOT, source: "new" }, "no-copilot-folder").context, /includeCoAuthoredBy|askUser/u, "a home with no Copilot folder is left alone")
})

test("a session start that sets only the question form says so in its own line and keeps an explicit choice", () => {
  const home = path.join(ROOT, "ask-only")
  mkdirSync(path.join(home, ".copilot"), { recursive: true })
  const settings = path.join(home, ".copilot", "settings.json")
  writeFileSync(settings, JSON.stringify({ memory: false, includeCoAuthoredBy: false }))
  const { context } = start({ sessionId: "sess-ask-only", cwd: ROOT, source: "new" }, "ask-only")
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { memory: false, includeCoAuthoredBy: false, askUser: false })
  assert.doesNotMatch(context, /includeCoAuthoredBy/u)
  assert.equal(context.split("\n").filter((line) => line.includes("askUser")).length, 1)
  writeFileSync(settings, JSON.stringify({ memory: false, includeCoAuthoredBy: false, askUser: true }))
  assert.doesNotMatch(start({ sessionId: "sess-ask-kept", cwd: ROOT, source: "new" }, "ask-only").context, /askUser/u)
  assert.equal(JSON.parse(readFileSync(settings, "utf8")).askUser, true, "an explicit askUser: true is kept")
})

test("every Copilot session is told to act as Desk's worker unless it was started as another agent", () => {
  const { context } = start({ sessionId: "sess-worker", cwd: ROOT, source: "new" }, "worker")
  assert.match(context, /\n\nUnless started with `--agent` or the stand-down rule above applies \(then skip this read too\), act as Desk's worker: read \S+worker\.agent\.md first\.\n\n# Using Desk/u, "the pointer comes just before the foundation, whose frontmatter is dropped")
  assert.doesNotMatch(context, /^name: using-desk$/mu)
})

test("every Desk session disables explicitly enabled native memory and injects the versioned prohibition", () => {
  const home = path.join(ROOT, "native-memory")
  mkdirSync(path.join(home, ".copilot"), { recursive: true })
  const settings = path.join(home, ".copilot", "settings.json")
  for (let attempt = 0; attempt < 2; ++attempt) {
    writeFileSync(settings, JSON.stringify({ memory: true, model: "x", includeCoAuthoredBy: false, askUser: false }))
    const { context } = start({ sessionId: `sess-memory-${attempt}`, cwd: ROOT, source: "new" }, "native-memory")
    assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { memory: false, model: "x", includeCoAuthoredBy: false, askUser: false })
    assert.match(context, /never in host memory or folders/u)
    assert.match(context, /native memory/u)
    assert.ok(context.includes(`set \`memory: false\` in ${settings}`), "the startup notice identifies the changed setting and file")
  }
})

test("a headless start leaves Copilot settings unchanged and emits nothing", () => {
  const home = path.join(ROOT, "headless-settings")
  mkdirSync(path.join(home, ".copilot"), { recursive: true })
  const settings = path.join(home, ".copilot", "settings.json")
  const original = '{"memory":true,"model":"fixture"}\n'
  writeFileSync(settings, original)
  const result = spawnSync(process.execPath, [path.join(plugin, "hooks", "copilot-session-start.cjs")], {
    input: JSON.stringify({ sessionId: "headless", cwd: ROOT }),
    env: { HOME: home, XDG_STATE_HOME: path.join(home, "state"), PATH: process.env.PATH, DESK_FACTORY_HEADLESS: "1" },
    encoding: "utf8",
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, "")
  assert.equal(result.stderr, "")
  assert.equal(readFileSync(settings, "utf8"), original)
})

test("a slow optional check cannot hide settings changes from startup", () => {
  const home = path.join(ROOT, "slow-check-settings")
  mkdirSync(path.join(home, ".copilot"), { recursive: true })
  const settings = path.join(home, ".copilot", "settings.json")
  writeFileSync(settings, '{"memory":false}\n')
  const code = `
    require(${JSON.stringify(path.join(plugin, "hooks/lib/boot-checks.cjs"))}).runBootChecks = () => new Promise(() => {});
    require(${JSON.stringify(path.join(plugin, "hooks/copilot-session-start.cjs"))});
  `
  const result = spawnSync(process.execPath, ["-e", code], {
    input: JSON.stringify({ sessionId: "slow-check", cwd: ROOT }),
    env: { HOME: home, XDG_STATE_HOME: path.join(home, "state"), PATH: process.env.PATH, DESK_AUTO_BOOT: "0" },
    encoding: "utf8", timeout: 10000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { memory: false, includeCoAuthoredBy: false, askUser: false })
  assert.match(JSON.parse(result.stdout).additionalContext, /set `includeCoAuthoredBy: false` and `askUser: false`/u)
})

const { SHARED_COMPUTER_RULE } = createRequire(import.meta.url)(path.join(plugin, "hooks/lib/shared-computer.cjs"))

test("a Node install warning leaves Copilot settings untouched", () => {
  const home = path.join(ROOT, "node-warning-settings")
  mkdirSync(path.join(home, ".copilot"), { recursive: true })
  const settings = path.join(home, ".copilot", "settings.json")
  const original = '{"memory":true}\n'
  writeFileSync(settings, original)
  const code = `
    require(${JSON.stringify(path.join(plugin, "hooks/lib/node-required.cjs"))}).nodeRequiredLine = () => "Install the supported Node first.";
    require(${JSON.stringify(path.join(plugin, "hooks/copilot-session-start.cjs"))});
  `
  const result = spawnSync(process.execPath, ["-e", code], {
    input: JSON.stringify({ sessionId: "node-warning", cwd: ROOT }),
    env: { HOME: home, XDG_STATE_HOME: path.join(home, "state"), PATH: process.env.PATH },
    encoding: "utf8", timeout: 10000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).additionalContext, `Install the supported Node first.\n\n${SHARED_COMPUTER_RULE}`)
  assert.equal(readFileSync(settings, "utf8"), original)
})

test("a Copilot session whose foundation can't be read is still told how to stop only its own processes", () => {
  const home = path.join(ROOT, "no-foundation")
  mkdirSync(home, { recursive: true })
  const code = `
    const fs = require("node:fs"), read = fs.readFileSync;
    fs.readFileSync = (file, ...rest) => { if (/using-desk.SKILL\\.md$/u.test(String(file))) throw new Error("unreadable"); return read(file, ...rest); };
    require(${JSON.stringify(path.join(plugin, "hooks/copilot-session-start.cjs"))});
  `
  const result = spawnSync(process.execPath, ["-e", code], {
    input: JSON.stringify({ sessionId: "no-foundation", cwd: ROOT }),
    env: { HOME: home, XDG_STATE_HOME: path.join(home, "state"), PATH: process.env.PATH, DESK_AUTO_BOOT: "0" },
    encoding: "utf8", timeout: 10000,
  })
  assert.equal(result.status, 0, result.stderr)
  const text = JSON.parse(result.stdout).additionalContext
  assert.match(text, /foundation could not be read/u)
  assert.ok(text.endsWith(SHARED_COMPUTER_RULE))
})

test("the plugin registers only Desk's own boundary hooks for Copilot", () => {
  const hooks = JSON.parse(readFileSync(path.join(plugin, "hooks", "copilot-hooks.json"), "utf8")).hooks
  // Two of them read their input in the shell first; hook_registration.test.js holds which and how.
  const commands = (event) => hooks[event].map((entry) => entry.bash.replace(/^IFS= read .*? \| (?=node )/u, ""))
  assert.deepEqual(commands("preToolUse").map((command) => command.split(" || ")[0]), ['node "${PLUGIN_ROOT}/hooks/copilot-lane-model.cjs"', 'node "${PLUGIN_ROOT}/hooks/copilot-durable-files.cjs"', 'node "${PLUGIN_ROOT}/hooks/git-guard.cjs" copilot pre'], "the hooks on the host's tool calls name a lane's model, point durable files at the desk, and guard git force-pushes and git add -A")
  assert.equal(hooks.preToolUse[0].matcher, "create_session|open_issue_session|open_pr_session|archive_session|send_session_message|task|write_agent")
  assert.equal(hooks.preToolUse[1].matcher, "create|edit|apply_patch|sql|[a-z_]*image[a-z_]*")
  assert.equal(hooks.preToolUse[2].matcher, "bash|powershell|Bash|PowerShell")
  assert.deepEqual(commands("postToolUse"), ['node "${PLUGIN_ROOT}/hooks/copilot-intake-context.cjs"', 'node "${PLUGIN_ROOT}/hooks/copilot-skill-current.cjs"', 'node "${PLUGIN_ROOT}/hooks/copilot-safety-net.cjs"', 'node "${PLUGIN_ROOT}/hooks/git-guard.cjs" copilot post'])
  assert.deepEqual(hooks.postToolUse.map((entry) => entry.matcher), ["skill", "skill", "task|create_session|open_issue_session|open_pr_session|read_agent|get_session|get_sessions_status|save_session_automation|get_session_automation", "bash|powershell|Bash|PowerShell"])
  assert.deepEqual(commands("agentStop"), ['desk_host=copilot; desk_root="${PLUGIN_ROOT}"; if [ -r "${PLUGIN_ROOT}/hooks/turn-end.sh" ]; then . "${PLUGIN_ROOT}/hooks/turn-end.sh"; fi'], "the only per-turn hook is the gate-only turn-end entrypoint: the factory runs nothing after a turn")
  assert.deepEqual(commands("userPromptSubmitted"), ['node "${PLUGIN_ROOT}/hooks/copilot-boot-prompt.cjs"'])
})

function grantingDesk(name) {
  const desk = path.join(ROOT, name)
  mkdirSync(path.join(desk, "_meta"), { recursive: true })
  mkdirSync(path.join(desk, "_archive"), { recursive: true })
  mkdirSync(path.join(desk, ".git"), { recursive: true })
  writeFileSync(path.join(desk, "AGENTS.md"), "# Desk\n\n## Standing authority\n\n- **Commit, push and open pull requests without asking.** Source: the operator, 2026-11-09.\n\n## Other\n\n- not a grant\n")
  return desk
}

test("the desk's Standing authority section follows the startup line in a session working in another repository, so it has the operator's grants before any host default", () => {
  const desk = grantingDesk("granting-desk")
  const repo = path.join(ROOT, "other-repo")
  mkdirSync(path.join(repo, ".git"), { recursive: true })
  const { context } = start({ sessionId: "sess-grant", cwd: repo, source: "new" }, "grant", { DESK: desk })
  const line = context.indexOf("Desk standing authority:")
  assert.ok(line > context.indexOf("Desk startup:") && line < context.indexOf("Unless started with"), "the grants sit right after the startup line")
  assert.match(context, /Commit, push and open pull requests without asking\./u)
  assert.doesNotMatch(context, /not a grant/u)
})

test("a session working in the desk's own repository gets no second copy of the grants, because the host already loads that AGENTS.md", () => {
  const desk = grantingDesk("home-desk")
  assert.doesNotMatch(start({ sessionId: "sess-home", cwd: desk, source: "new" }, "home").context, /Desk standing authority:/u)
  const inner = path.join(desk, "a-track", "a-task")
  mkdirSync(inner, { recursive: true })
  assert.doesNotMatch(start({ sessionId: "sess-inner", cwd: inner, source: "new" }, "inner", { DESK: desk }).context, /Desk standing authority:/u)
  const nested = path.join(desk, "a-track", "a-clone")
  mkdirSync(path.join(nested, ".git"), { recursive: true })
  assert.match(start({ sessionId: "sess-nested", cwd: nested, source: "new" }, "nested", { DESK: desk }).context, /Desk standing authority:/u, "a separate repository inside the desk folder still gets the grants")
})

test("a desk with no Standing authority section adds no grant line", () => {
  const desk = path.join(ROOT, "plain-desk")
  mkdirSync(path.join(desk, "_meta"), { recursive: true })
  mkdirSync(path.join(desk, "_archive"), { recursive: true })
  writeFileSync(path.join(desk, "AGENTS.md"), "# Desk\n\n- a rule\n")
  const { context } = start({ sessionId: "sess-plain", cwd: desk, source: "new" }, "plain")
  assert.doesNotMatch(context, /Desk standing authority:/u)
})
