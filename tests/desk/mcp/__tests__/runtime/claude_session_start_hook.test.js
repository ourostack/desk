// The Claude SessionStart hook is Node, so it never depends on which `bash` is first on PATH. It exits 0 on every path and honours the headless flag.
// Every run gets its own throwaway HOME and desk, a registry with no checks, and a factory start that does nothing.
import "../_isolated_env.mjs"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import fs, { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { bootFixtureEnv } from "../_boot_fixture.js"
import { removeTreeSync } from "../_remove_tree.js"
import { FRONT_DOOR_TOOLS } from "../../../../../plugins/desk/mcp/src/runtime/front-door.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url)).replace(/[\\/]$/u, "")
const hook = path.join(plugin, "hooks", "claude-session-start.cjs")
const foundationPath = path.join(plugin, "skills", "using-desk", "SKILL.md")
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "claude-start-")))
test.after(() => removeTreeSync(ROOT))

const fixture = path.join(ROOT, "boot-fixture.cjs")
writeFileSync(fixture, 'module.exports = { checks: [], startFactory: async () => true, migrationLine: async () => "" };\n')

let counter = 0
function scratch(extra = {}, bootFixture = fixture) {
  const dir = path.join(ROOT, `run-${counter += 1}`)
  const home = path.join(dir, "home")
  const desk = path.join(dir, "desk")
  mkdirSync(home, { recursive: true })
  mkdirSync(path.join(desk, "_meta"), { recursive: true })
  mkdirSync(path.join(desk, "_archive"), { recursive: true })
  const env = {
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: home,
    USERPROFILE: home,
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    DESK: desk,
    CLAUDE_PLUGIN_ROOT: plugin,
    // The hook's own boot has its own tests below; every other test runs without one.
    DESK_AUTO_BOOT: "0",
    ...extra,
  }
  return { dir, env: bootFixtureEnv(env, bootFixture) }
}

const runNode = (args, env) => spawnSync(process.execPath, [hook, ...args], { env, encoding: "utf8", cwd: ROOT })
const context = (stdout) => JSON.parse(stdout).hookSpecificOutput.additionalContext

function sessionStart(env, source, session_id = "workshop", script = hook) {
  const result = spawnSync(process.execPath, [script, foundationPath], {
    env, cwd: ROOT, encoding: "utf8", timeout: 10_000,
    input: JSON.stringify({ hook_event_name: "SessionStart", source, session_id }),
  })
  assert.equal(result.status, 0, result.stderr)
  return context(result.stdout)
}

// Simulate an older release's tools/list without installing a second plugin or reading a conversation.
function withTools({ dir, env }, tools) {
  const root = path.join(dir, "earlier")
  const runtime = path.join(root, "mcp", "src", "runtime")
  mkdirSync(runtime, { recursive: true })
  writeFileSync(path.join(runtime, "front-door.js"), `exports.FRONT_DOOR_TOOLS = ${JSON.stringify(tools)};\n`)
  return { ...env, CLAUDE_PLUGIN_ROOT: root }
}

test("each Claude resume supplies the new input until the cached task_update is reset, even after an abandoned hook", async () => {
  const run = scratch()
  const earlier = structuredClone(FRONT_DOOR_TOOLS)
  const loaded = earlier.find(tool => tool.name === "task_update")
  loaded.description = "Update a card."
  delete loaded.inputSchema.properties.correct
  const old = withTools(run, earlier)
  const cold = sessionStart(old, "startup")
  assert.equal(sessionStart(old, "resume"), cold)
  const abandoned = spawn(process.execPath, [hook, foundationPath], { env: run.env, cwd: ROOT, timeout: 10_000 })
  abandoned.stdout.destroy()
  abandoned.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", source: "resume", session_id: "workshop" }))
  assert.equal(await new Promise(resolve => abandoned.on("close", resolve)), 0)
  const current = sessionStart(run.env, "startup", "another-session")
  const resumed = sessionStart(run.env, "resume")
  const preview = resumed.slice(0, 2000)
  assert.match(preview, /task_update\.correct/u)
  assert.equal(Object.hasOwn(loaded.inputSchema.properties, "correct"), false)
  const schema = JSON.parse(preview.match(/task_update\.correct[^:{]*: (\{.*\})/u)[1])
  assert.equal(schema.type, "array")
  assert.deepEqual(schema.items.required, ["wrong", "right", "checked"])
  assert.match(schema.items.properties.wrong.description, /match once/u)
  assert.doesNotMatch(preview, /ToolSearch|^task_archive[.:]/mu)
  assert.equal(sessionStart(run.env, "resume"), resumed)
  assert.equal(sessionStart(run.env, "resume", "another-session"), current)
  assert.equal(sessionStart(run.env, "compact"), current)
  assert.equal(sessionStart(run.env, "resume"), current)
})

test("a resume distinguishes new, revised and retired tools and inputs without repeating stale instructions", () => {
  const run = scratch()
  const tool = (name, description, properties, required = []) => ({ name, description, inputSchema: { type: "object", properties, required } })
  const earlier = [
    tool("measure", "Stale guidance.", { width: { type: "string" }, depth: { type: "number" } }),
    tool("weigh", "Stale guidance.", {}),
    tool("obsolete", "Stale guidance.", {}),
  ]
  sessionStart(withTools(run, earlier), "startup")
  const updated = [
    tool("measure", "Measure a panel.", { width: { type: "integer", minimum: 1 } }, ["width"]),
    tool("weigh", "Weigh a parcel.", {}),
    tool("label", "Label a parcel.", { title: { type: "string" } }),
  ]
  const text = sessionStart(withTools(run, updated), "resume")
  assert.match(text, /measure\.width.*required.*"integer".*"minimum":1/u)
  assert.match(text, /Removed input.*measure\.depth/u)
  assert.match(text, /Removed tools.*obsolete/u)
  assert.match(text, /weigh.*Weigh a parcel/u)
  assert.match(text, /label.*"title"/u)
  assert.doesNotMatch(text, /Stale guidance/u)
})

function currentList(env, text) {
  const place = text.slice(0, 2000).match(/`([^`\n]*claude-tools[^`\n]*?\.json)`/u)?.[1]
  assert.ok(place, "the preview names the current list")
  const file = path.normalize(place.replace(/^\$XDG_STATE_HOME(?=\/)/u, () => env.XDG_STATE_HOME).replace(/^~(?=\/)/u, () => env.HOME))
  const tools = JSON.parse(readFileSync(file, "utf8"))
  assert.deepEqual(tools.task_update.inputSchema.properties.correct.items.required, ["wrong", "right", "checked"])
  return file
}

// The registered hook that answers a Read, and the paths Claude would run it for. Claude writes C:\\ as //c/.
const registered = JSON.parse(readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8")).hooks.PreToolUse
const listHooks = registered.filter(({ hooks }) => hooks.some(({ command }) => command.includes("claude-tool-list")))
function runsFor(file) {
  const [, folder, name] = /^Read\(\/\/\*\*\/([\w-]+)\/\*(\.\w+)\)$/u.exec(listHooks[0].hooks[0].if)
  const parts = file.replace(/^([A-Z]):/u, (_, drive) => `/${drive.toLowerCase()}`).split(/[\\/]/u)
  return parts.at(-2) === folder && parts.at(-1).endsWith(name)
}

function readAnswer(env, file_path, tool_name = "Read") {
  const [, script] = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"$/u.exec(listHooks[0].hooks[0].command)
  const result = spawnSync(process.execPath, [path.join(plugin, script)], { env, cwd: ROOT, encoding: "utf8", timeout: 10_000, input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input: { file_path } }) })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout && JSON.parse(result.stdout).hookSpecificOutput.permissionDecision
}

test("a resumed session is given the lines of each changed tool, and Read opens that list without asking and nothing else", () => {
  const run = scratch()
  // `task_update` gets new inputs too long to print whole, so the message names the lines instead.
  const earlier = FRONT_DOOR_TOOLS.map(tool => tool.name === "task_update" ? { ...tool, inputSchema: { ...tool.inputSchema, properties: {} } } : tool)
  sessionStart(withTools(run, earlier), "startup")
  for (const text of [sessionStart(run.env, "resume"), sessionStart(run.env, "resume", "another-session")]) {
    const file = currentList(run.env, text)
    const [, from, to] = text.slice(0, 2000).match(/task_update (?:\(lines )?(\d+)-(\d+)/u)
    const entry = readFileSync(file, "utf8").split("\n").slice(from - 1, to).join("\n").replace(/,$/u, "")
    const { name, description, inputSchema } = FRONT_DOOR_TOOLS.find(tool => tool.name === "task_update")
    assert.deepEqual(JSON.parse(`{${entry}}`), JSON.parse(JSON.stringify({ [name]: { description, inputSchema } })))
    assert.equal(runsFor(file), true, "Claude runs the hook for the path in the message")
    assert.equal(readAnswer(run.env, file), "allow")
    assert.equal(readAnswer(run.env, file, "Edit"), "")
  }
  const file = currentList(run.env, sessionStart(run.env, "resume"))
  const dir = path.dirname(file)
  assert.equal(readAnswer(run.env, file.replace(/\.json$/u, "")), "")
  assert.equal(readAnswer(run.env, path.join(dir, "..", "private.json")), "")
  assert.equal(readAnswer(run.env, `${dir}/../claude-tools/${path.basename(file)}`), "", "a path that climbs, which a link could lead elsewhere")
  assert.equal(readAnswer(run.env, path.basename(file)), "", "a name without its folder")
  assert.equal(readAnswer(run.env, undefined), "")
  const copy = path.join(run.dir, "claude-tools", path.basename(file))
  cpSync(file, copy)
  assert.equal(readAnswer(run.env, copy), "", "the same list somewhere else")
  writeFileSync(file, "{}")
  assert.equal(readAnswer(run.env, file), "", "a list Desk didn't write")
})

test("the hook is registered for Claude's Read of a tool list, and for no other file", () => {
  assert.deepEqual(listHooks.map(({ matcher, hooks }) => [matcher, hooks.length]), [["Read", 1]])
  const name = `${"a".repeat(64)}.json`
  assert.equal(runsFor(`/home/robin/.local/state/ouroboros-skills/desk/claude-tools/${name}`), true)
  assert.equal(runsFor(`C:\\Users\\robin\\.local\\state\\ouroboros-skills\\desk\\claude-tools\\${name}`), true)
  assert.equal(runsFor("/home/robin/project/package.json"), false)
})

test("a list reached through a link to Desk's state folder opens by either path", () => {
  const run = scratch()
  const real = path.join(run.dir, "real-state")
  mkdirSync(real)
  symlinkSync(real, path.join(run.dir, "linked-state"), "junction")
  run.env.XDG_STATE_HOME = path.join(run.dir, "linked-state")
  const file = currentList(run.env, sessionStart(run.env, "resume"))
  assert.equal(readAnswer(run.env, file), "allow")
  assert.equal(readAnswer(run.env, realpathSync.native(file)), "allow")
})

test("a path outside Desk's folder is refused without asking the disk about it", async (t) => {
  const { opensToolList } = createRequire(import.meta.url)(path.join(plugin, "hooks", "lib", "claude-tool-updates.cjs"))
  // Without Desk's own folder, looking for it fails first and the path is never reached.
  mkdirSync(path.join(resolveDeskStateDir(), "claude-tools"), { recursive: true })
  const asked = []
  // Every call that takes a path, with its callback, promise and `native` forms.
  const watch = (owner, name) => {
    const real = owner[name]
    const { native } = real
    t.mock.method(owner, name, (...args) => { asked.push(args.map(String).join(" ")); return real(...args) })
    if (native) owner[name].native = (...args) => { asked.push(args.map(String).join(" ")); return native(...args) }
  }
  for (const owner of [fs, fs.promises]) {
    for (const name of Object.keys(owner)) if (typeof owner[name] === "function" && /^[a-z]/u.test(name)) watch(owner, name)
  }
  const name = `${"a".repeat(64)}.json`
  for (const file_path of [`//workshop-server/share/claude-tools/${name}`, `\\\\workshop-server\\share\\claude-tools\\${name}`, `/net/workshop-server/claude-tools/${name}`]) {
    assert.equal(await opensToolList({ tool_name: "Read", tool_input: { file_path } }), false)
  }
  assert.ok(asked.length > 0, "the calls are being watched")
  assert.deepEqual(asked.filter(file => file.includes("workshop-server")), [])
})

// Agency starts a session from its own copy and hands the hook to the newest release on disk, while Claude keeps showing the copy's tools.
function agencySession(run, tools) {
  const copy = path.join(run.dir, "agency", "plugins", "sessions", "agency-plugin-1", "root-0", "desk")
  const newest = path.join(run.env.XDG_CACHE_HOME, "ouroboros-skills", "desk", "release-copies", "2.0.0")
  for (const [root, version] of [[copy, "1.0.0"], [newest, "2.0.0"]]) {
    mkdirSync(path.join(root, "mcp"), { recursive: true })
    cpSync(path.join(plugin, "hooks"), path.join(root, "hooks"), { recursive: true })
    cpSync(path.join(plugin, "mcp", "src"), path.join(root, "mcp", "src"), { recursive: true })
    cpSync(path.join(plugin, "mcp", "package.json"), path.join(root, "mcp", "package.json"))
    writeFileSync(path.join(root, "plugin.json"), JSON.stringify({ name: "desk", version }))
  }
  writeFileSync(path.join(copy, "mcp", "src", "runtime", "front-door.js"), `export const FRONT_DOOR_TOOLS = ${JSON.stringify(tools)}\n`)
  writeFileSync(path.join(newest, "mcp", "src", "runtime", "front-door.js"), `export const FRONT_DOOR_TOOLS = ${JSON.stringify(FRONT_DOOR_TOOLS)}\n`)
  writeFileSync(path.join(newest, ".complete.json"), "{}")
  return { copy, env: { ...run.env, CLAUDE_PLUGIN_ROOT: copy } }
}

function withoutCorrect() {
  const tools = structuredClone(FRONT_DOOR_TOOLS)
  delete tools.find(tool => tool.name === "task_update").inputSchema.properties.correct
  return tools
}

test("a session Agency hands to a newer release is compared with the tools its own copy showed", () => {
  const run = scratch()
  const { copy, env } = agencySession(run, withoutCorrect())
  const start = (source) => sessionStart(env, source, "workshop", path.join(copy, "hooks", "claude-session-start.cjs"))
  assert.doesNotMatch(start("startup"), /task_update\.correct/u)
  assert.match(start("resume").slice(0, 2000), /task_update\.correct/u)
  start("compact")
  assert.match(start("resume").slice(0, 2000), /task_update\.correct/u)
})

test("a hand-over from a release that doesn't name its copy points to the current inputs", () => {
  const run = scratch()
  const env = { ...run.env, DESK_HOOK_DELEGATED: "1" }
  sessionStart(env, "startup")
  currentList(run.env, sessionStart(env, "resume"))
})

test("input that has already arrived is read even when the process is held up past the wait", () => {
  const lib = path.join(plugin, "hooks", "lib", "claude-tool-updates.cjs")
  const script = `require(${JSON.stringify(lib)}).sessionInput().then(input => process.stdout.write(String(input.source))); const until = Date.now() + 900; while (Date.now() < until);`
  const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", input: JSON.stringify({ source: "resume" }), timeout: 10_000 })
  assert.equal(result.stdout, "resume", result.stderr)
})

test("a change too long for the preview names the new inputs, and month-old lists are removed", () => {
  const run = scratch()
  const earlier = withoutCorrect().map(tool => tool.name === "task_update" ? { ...tool, description: "Update a card." } : { ...tool, description: `Earlier: ${tool.name}` })
  sessionStart(withTools(run, earlier), "startup")
  // This session's own list outlives the 30 days: it is what the resume compares with.
  const lists = path.join(resolveDeskStateDir({ env: run.env }), "claude-tools")
  for (const name of readdirSync(lists)) utimesSync(path.join(lists, name), new Date(0), new Date(0))
  const text = sessionStart(run.env, "resume").slice(0, 2000)
  const file = currentList(run.env, text)
  assert.match(text, /new inputs: correct/u)
  const stale = path.join(path.dirname(file), `${"a".repeat(64)}.json`)
  writeFileSync(stale, "{}")
  utimesSync(stale, new Date(0), new Date(0))
  sessionStart(withTools(run, FRONT_DOOR_TOOLS.slice(1)), "resume")
  assert.equal(existsSync(stale), false)
  assert.equal(existsSync(file), true)
})

test("a rollback warns about an input first loaded after the update, until the context resets", () => {
  const run = scratch()
  const original = sessionStart(run.env, "startup")
  const updated = structuredClone(FRONT_DOOR_TOOLS)
  updated.find(tool => tool.name === "task_update").inputSchema.properties.extra = { type: "string" }
  const newer = withTools(run, updated)
  assert.match(sessionStart(newer, "resume"), /task_update\.extra.*string/u)
  const rollback = sessionStart(run.env, "resume")
  assert.match(rollback, /Removed input: task_update\.extra/u)
  assert.equal(sessionStart(run.env, "resume"), rollback)
  assert.match(sessionStart(newer, "resume"), /task_update\.extra.*string/u)
  assert.equal(sessionStart(run.env, "clear"), original)
  assert.equal(sessionStart(run.env, "resume"), original)
})

test("after three different lists the hook keeps pointing to the current inputs, including on a rollback", () => {
  const run = scratch()
  const original = sessionStart(run.env, "startup")
  const second = structuredClone(FRONT_DOOR_TOOLS)
  second.find(tool => tool.name === "task_update").inputSchema.properties.extra = { type: "string" }
  const third = structuredClone(FRONT_DOOR_TOOLS)
  third.find(tool => tool.name === "task_archive").description = "Archive a workshop task."
  sessionStart(withTools(run, second), "resume")
  for (const tools of [third, second, FRONT_DOOR_TOOLS]) {
    const text = sessionStart(withTools(run, tools), "resume")
    const file = currentList(run.env, text)
    const current = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(Object.hasOwn(current.task_update.inputSchema.properties, "extra"), tools === second)
    assert.equal(current.task_archive.description, tools.find(tool => tool.name === "task_archive").description)
  }
  assert.equal(sessionStart(run.env, "compact"), original)
  assert.equal(sessionStart(run.env, "resume"), original)
})

test("a legacy or damaged record keeps pointing to the current list until reset, without exposing the state directory", () => {
  const run = scratch()
  run.env.XDG_STATE_HOME = path.join(run.dir, "workstationfolder2026")
  const legacy = sessionStart(run.env, "resume")
  assert.doesNotMatch(legacy, /workstationfolder2026|<redacted segment>/u)
  const file = currentList(run.env, legacy)
  assert.equal(sessionStart(run.env, "resume"), legacy)
  writeFileSync(file, "corrupt record")
  assert.equal(sessionStart(run.env, "resume"), legacy)
  currentList(run.env, legacy)
  const quiet = sessionStart(run.env, "clear")
  assert.equal(sessionStart(run.env, "resume"), quiet)
  const other = withTools(run, FRONT_DOOR_TOOLS.filter(tool => tool.name !== "task_update"))
  sessionStart(other, "startup")
  const changed = sessionStart(run.env, "resume")
  assert.match(changed.slice(0, 2000), /task_update/u)
  assert.equal(currentList(run.env, changed), file)
  assert.ok(changed.length < quiet.length + 1800)
})

test("a long list of removals leaves the current list and the startup line in the preview", () => {
  const run = scratch()
  const retired = Array.from({ length: 34 }, (_, i) => ({ ...FRONT_DOOR_TOOLS[0], name: `retired_${"x".repeat(49)}_${i}` }))
  sessionStart(withTools(run, [...FRONT_DOOR_TOOLS, ...retired]), "startup")
  const text = sessionStart(run.env, "resume")
  const preview = Buffer.from(text).subarray(0, 2000).toString("utf8")
  assert.match(preview, /Removed/u)
  assert.doesNotMatch(preview, /changed: \./u)
  assert.match(preview, /Desk startup:/u)
  currentList(run.env, preview)
})

test("a prior descriptor without declared properties still leads to the current inputs on every resume", () => {
  const run = scratch()
  delete run.env.XDG_STATE_HOME
  const earlier = FRONT_DOOR_TOOLS.map(tool => tool.name === "task_update" ? { ...tool, inputSchema: { type: "object" } } : tool)
  sessionStart(withTools(run, earlier), "startup")
  const text = sessionStart(run.env, "resume")
  const file = currentList(run.env, text)
  assert.ok(text.includes(`\`${file.split(path.sep).join("/")}\``), "Claude's file tools can open the path as printed")
  assert.equal(sessionStart(run.env, "resume"), text)
})

test("a missing session id, a read-only child and unavailable state never disturb startup or consume a resume", () => {
  const run = scratch()
  const expected = sessionStart(run.env, "startup", "")
  const old = withTools(run, FRONT_DOOR_TOOLS.filter(tool => tool.name !== "desk_ready"))
  sessionStart(old, "startup")
  assert.equal(sessionStart({ ...run.env, DESK_READ_ONLY_CHILD: "1" }, "resume"), expected)
  assert.equal(sessionStart({ ...run.env, XDG_STATE_HOME: fixture }, "resume"), expected)
  assert.match(sessionStart(run.env, "resume"), /New tool desk_ready/u)
  for (const source of ["clear", "compact"]) {
    sessionStart(old, "startup")
    assert.equal(sessionStart(run.env, source), expected)
    assert.equal(sessionStart(run.env, "resume"), expected)
  }
})

test("Claude starts without a selected agent get worker setup advice, never an override", () => {
  const { env } = scratch()
  const start = (source, agent_type) => {
    const result = spawnSync(process.execPath, [hook], {
      env, cwd: ROOT, encoding: "utf8", timeout: 10_000,
      input: JSON.stringify({ hook_event_name: "SessionStart", source, agent_type }),
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout).systemMessage
  }
  assert.match(start("startup"), /claude --agent desk:worker.*"agent": "desk:worker"/u)
  for (const agent of ["desk:worker", "desk:observer", "team:worker"]) assert.equal(start("startup", agent), undefined)
  assert.equal(start("resume"), undefined)
})

test("the hook prints the SessionStart envelope: the startup line first, then the foundation, then the one RFC line", () => {
  const { env } = scratch()
  const result = runNode([foundationPath], env)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.endsWith("\n"), true)
  const payload = JSON.parse(result.stdout)
  assert.deepEqual(Object.keys(payload), ["hookSpecificOutput"])
  assert.deepEqual(Object.keys(payload.hookSpecificOutput), ["hookEventName", "additionalContext"])
  assert.equal(payload.hookSpecificOutput.hookEventName, "SessionStart")
  const text = payload.hookSpecificOutput.additionalContext
  const foundation = text.indexOf("Within the human's intent")
  assert.ok(text.startsWith("Desk startup:"), "the startup line leads")
  assert.ok(text.indexOf("Desk runs the session boot itself") < foundation)
  // A main session is told how to stop only its own processes before it runs anything (ourostack/desk#4337).
  assert.match(text, /use its task ID, shell ID or exact process ID/u)
  assert.match(text, /on a Mac an option after `pkill`'s pattern counts as another pattern/u)
  // The separator follows the plugin root's own spelling: a Windows root keeps its backslashes.
  const sep = plugin.includes("\\") ? "\\" : "/"
  assert.ok(text.endsWith(`Desk RFC: ${plugin}${sep}docs${sep}agentic-engineering-v3-rfc.md\n`))
})

test("the foundation path defaults to the plugin's own when the host passes none, and the plugin root to the hook's own folder", () => {
  const { env } = scratch()
  delete env.CLAUDE_PLUGIN_ROOT
  const result = runNode([], env)
  assert.equal(result.status, 0, result.stderr)
  const text = context(result.stdout)
  assert.match(text, /Within the human's intent/u)
  const root = path.resolve(path.dirname(hook), "..")
  const sep = root.includes("\\") ? "\\" : "/"
  assert.ok(text.endsWith(`Desk RFC: ${root}${sep}docs${sep}agentic-engineering-v3-rfc.md\n`))
})

const { SHARED_COMPUTER_RULE } = createRequire(import.meta.url)(path.join(plugin, "hooks/lib/shared-computer.cjs"))

test("a foundation that cannot be read prints the boot fallback, which names no script, and still exits 0", () => {
  const { env, dir } = scratch()
  const missing = path.join(dir, "no-such-SKILL.md")
  const result = runNode([missing], env)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(context(result.stdout), `desk worker boot — the Desk foundation could not be read from ${missing}. Desk runs its own boot; its result comes with your first Desk tool reply, and desk:session-start explains it. The boot's instructions are for the operator's session: a child agent with a bounded brief, or a session the operator told not to boot, follows its brief and ignores them.\n\n${SHARED_COMPUTER_RULE}`)
})

test("a Node too old for Desk gets the install line, then how to stop only its own processes", () => {
  const code = `
    require(${JSON.stringify(path.join(plugin, "hooks/lib/node-required.cjs"))}).nodeRequiredLine = () => "Install the supported Node first.";
    require(${JSON.stringify(hook)});
  `
  const result = spawnSync(process.execPath, ["-e", code], { env: scratch().env, encoding: "utf8", cwd: ROOT })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(context(result.stdout), `Install the supported Node first.\n\n${SHARED_COMPUTER_RULE}`)
})

test("a startup too long for Claude Code to show whole points to the foundation, so nothing else is cut off", () => {
  const long = path.join(ROOT, "long-fixture.cjs")
  writeFileSync(long, 'module.exports = { checks: [], startFactory: async () => true, migrationLine: async () => `\\n\\nMigrations: ${"x".repeat(4000)} end` };\n')
  const text = context(runNode([foundationPath], scratch({}, long).env).stdout)
  assert.ok(text.length <= 10_000, `${text.length} characters`)
  assert.ok(text.startsWith("Desk startup:"), "the startup line still leads")
  assert.match(text, /Migrations: x+ end/u)
  assert.ok(text.includes(`Read ${foundationPath} before anything else.`))
  assert.ok(text.includes(SHARED_COMPUTER_RULE))
  assert.match(text, /Desk RFC: /u)
})

test("a plugin root whose Desk modules cannot be loaded gets the could-not-resolve line, with the foundation and RFC line after it", () => {
  const { env, dir } = scratch()
  const bare = path.join(dir, "bare-plugin")
  mkdirSync(path.join(bare, "skills", "using-desk"), { recursive: true })
  cpSync(foundationPath, path.join(bare, "skills", "using-desk", "SKILL.md"))
  const result = runNode([], { ...env, CLAUDE_PLUGIN_ROOT: bare })
  assert.equal(result.status, 0, result.stderr)
  const text = context(result.stdout)
  assert.ok(text.startsWith("Desk startup: Desk could not resolve its root in this hook, so the hook did not start the boot. Desk starts it with your first Desk tool reply;"))
  assert.match(text, /Within the human's intent/u)
})

test("a headless evaluator session prints nothing and exits 0, for exactly the values the shared rule names", () => {
  for (const [value, silent] of [["1", true], ["true", true], [" ", true], [" 0 ", true], ["0", false], ["", false]]) {
    const { env } = scratch({ DESK_FACTORY_HEADLESS: value })
    const result = runNode([foundationPath], env)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout === "", silent, JSON.stringify(value))
  }
})

test("a fake bash that exits 1 first on PATH changes nothing: the hook exits 0 with valid output", () => {
  const { env, dir } = scratch()
  const bin = path.join(dir, "bin")
  mkdirSync(bin, { recursive: true })
  const relay = "execvpe(/bin/bash) failed"
  writeFileSync(path.join(bin, "bash"), `#!/bin/sh\necho '${relay}' >&2\nexit 1\n`)
  chmodSync(path.join(bin, "bash"), 0o755)
  writeFileSync(path.join(bin, "bash.cmd"), `@echo ${relay} 1>&2\r\n@exit /b 1\r\n`)
  const fakeEnv = { ...env, PATH: `${bin}${path.delimiter}${env.PATH}` }
  // The fake really is what `bash` resolves to here (a shell fallback keeps this honest where bash.cmd is needed).
  const probe = spawnSync("bash", ["-c", "exit 0"], { env: fakeEnv, encoding: "utf8", shell: process.platform === "win32" })
  assert.equal(probe.status, 1)
  const result = spawnSync(process.execPath, [path.join(plugin, "hooks", "claude-session-start.cjs"), foundationPath], { env: fakeEnv, encoding: "utf8", cwd: ROOT })
  assert.equal(result.status, 0, result.stderr)
  assert.match(context(result.stdout), /Within the human's intent/u)
})

// Whatever line the migration check returns (pending, or could not be checked) is passed through as the resolver composed it; this does not depend on its wording.
const migrationFixture = path.join(ROOT, "migration-fixture.cjs")
writeFileSync(migrationFixture, 'module.exports = { checks: [], startFactory: async () => true, migrationLine: async () => "Desk migrations: sentinel-migration is reported by the check." };\n')

test("a migration line from the check is passed through, after the startup line and before the foundation", () => {
  const { env } = scratch({}, migrationFixture)
  const result = runNode([foundationPath], env)
  assert.equal(result.status, 0, result.stderr)
  const text = context(result.stdout)
  const line = text.indexOf("Desk migrations: sentinel-migration is reported by the check.")
  assert.ok(line > text.indexOf("Desk startup:"))
  assert.ok(line < text.indexOf("Within the human's intent"))
})

test("a host that closes the output pipe early does not make the hook fail", async () => {
  const { env } = scratch()
  const child = spawn(process.execPath, [hook, foundationPath], { env, cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] })
  child.stdout.destroy()
  const code = await new Promise((resolve) => child.on("close", resolve))
  assert.equal(code, 0)
})

// The real migration check, not a fixture: with a bash that fails the way the WSL relay with no distro does, each migration's Detect cannot run, and the line pending-migrations.js composes for that reaches the agent through this hook. It does not depend on the line's wording past its meaning. A Windows host resolves Git's bash and never the PATH one, so this stands in only where `bash` comes from PATH.
const realMigrationFixture = path.join(ROOT, "real-migration-fixture.cjs")
writeFileSync(realMigrationFixture, "module.exports = { checks: [], startFactory: async () => true };\n")

test("a migration Detect that cannot run because bash is the WSL relay is reported through the hook, not hidden", { skip: process.platform === "win32" }, () => {
  const { env, dir } = scratch({}, realMigrationFixture)
  const bin = path.join(dir, "relay-bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(path.join(bin, "bash"), "#!/bin/sh\necho '<3>WSL (9 - Relay) ERROR: CreateProcessCommon:818: execvpe(/bin/bash) failed: No such file or directory' >&2\nexit 1\n")
  chmodSync(path.join(bin, "bash"), 0o755)
  const result = runNode([foundationPath], { ...env, PATH: `${bin}${path.delimiter}${env.PATH}` })
  assert.equal(result.status, 0, result.stderr)
  const text = context(result.stdout)
  const line = text.indexOf("Desk migrations:")
  assert.ok(line > text.indexOf("Desk startup:"))
  assert.ok(line < text.indexOf("Within the human's intent"))
  assert.match(text, /could not be checked at startup because bash could not run/u)
})
