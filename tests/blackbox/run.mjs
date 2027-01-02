#!/usr/bin/env node
// Desk's black-box tester. It installs the shipped plugin folders the way Copilot and Claude Code do, starts them the way
// each host starts them (MCP servers from the host's MCP config, hooks from the host's hook manifest, the boot script),
// drives every user-facing behavior against a throwaway Git desk, compares the two hosts and measures time and memory.
// It never imports Desk's source, so a refactor that keeps behavior cannot break it. See README.md beside it.

import { execFileSync, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { McpSession, NativeReceiptCollector, nativeReceiptLaunch, nativeReceiptTraceRequested, nativeStageTraceRequested,
  nativeReceiptArtifactJson, NATIVE_RECEIPT_SOURCE_FILES } from "./lib/mcp.mjs"
import { hookContext, hookEntries, measureSkillIntake, observeIntakeStatus, runHook } from "./lib/hooks.mjs"
import { browserEnv, claudeConfigDir, copyTree, deskStateDir, git, installPlugins, makeDesk, makeHome, makeTempRoot, NOTES, personEnv, stageIndexNote, uncommittedChanges, WINDOWS } from "./lib/world.mjs"
import { childPids, treeRssKiB } from "./lib/proc.mjs"
import { actionsProgress } from "./lib/progress.mjs"
import { repeatWaitMs } from "./lib/repeat-wait.mjs"
import { removeTreeSync } from "../desk/mcp/__tests__/_remove_tree.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "..", "..")

// ---- options ----

function parseArgs(argv) {
  const options = {
    repeat: 1,
    hosts: ["copilot", "claude"],
    out: path.join(os.tmpdir(), "desk-blackbox-results"),
    cacheDir: process.env.DESK_BLACKBOX_CACHE ?? path.join(os.tmpdir(), "desk-blackbox-cache"),
    browser: true,
    mine: false,
    keep: false,
    plugins: path.join(repoRoot, "plugins"),
    semanticTimeoutMs: 180000,
    label: `${process.platform}-${process.arch}`,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => argv[++i]
    if (arg === "--repeat") options.repeat = Math.max(1, Number(next()))
    else if (arg === "--hosts") options.hosts = next().split(",")
    else if (arg === "--out") options.out = path.resolve(next())
    else if (arg === "--cache-dir") options.cacheDir = path.resolve(next())
    else if (arg === "--no-cache") options.cacheDir = null
    else if (arg === "--no-browser") options.browser = false
    else if (arg === "--mine") options.mine = true
    else if (arg === "--keep") options.keep = true
    else if (arg === "--plugins") options.plugins = path.resolve(next())
    else if (arg === "--label") options.label = next()
    else if (arg === "--semantic-timeout") options.semanticTimeoutMs = Number(next()) * 1000
    else if (arg === "--help") {
      console.log(fs.readFileSync(path.join(here, "README.md"), "utf8"))
      process.exit(0)
    } else throw new Error(`unknown option ${arg}`)
  }
  return options
}

// ---- known failures on main: the check still runs; a pass here is reported as fixed ----
// Each entry is a real bug, not a weakened check. Key: "<host>:<check id>" or "*:<check id>".
// Parity gaps use "parity:<parity id>".
const KNOWN = {
  "copilot:hook.session_start.no_flood": "On a loaded Mac the Desk session start context sometimes passes 10,000 characters in Copilot (10,830 in 1 of 3 runs, usually about 9,500). Claude Code's points to the foundation instead of including it past that length. The foundation alone is most of the budget, so any extra pre-check line tips it over.",
  "parity:speed.desk_session_start_hook_ms": "Copilot's Desk sessionStart hook does more than Claude Code's (it records the session folder for the server and checks Copilot's settings), and on Windows Copilot starts it through PowerShell: p50 1.4 s against 0.8 s on Windows CI; on macOS the two vary run to run between 0.9 and 2.8 s.",
  "parity:speed.boot_ms": "The boot script under Copilot's environment is slower than under Claude Code's on macOS: p50 8.1 s against 2.4 s, and 4.5 s against 2.3 s, in two 3-repeat runs (one other run was even).",
  "parity:reliability.hook.session_start.no_flood": "Follows copilot:hook.session_start.no_flood: only Claude Code's hook shortens a long context.",
  "parity:reliability.copilot_not_worse": "Copilot fails more checks than Claude Code only through the known Copilot failures above.",
  "parity:speed.desk_server_cold_start_ms": "On a loaded Mac (load average about 50) the Copilot server's cold start was slower in 2 of 5 runs (p50 660 ms against 280 ms, 1.9 s against 0.6 s) and even in the others; Linux and Windows CI show no gap.",
}

// ---- result recording ----

const results = [] // { repeat, host, id, area, ok, ms, error, known }
const metrics = [] // { repeat, host, name, value, unit }
const skillIntakeHooks = []
const parity = [] // { id, ok, detail }
const progress = actionsProgress(process.env)

function knownReason(host, id) {
  return KNOWN[`${host}:${id}`] ?? KNOWN[`*:${id}`] ?? null
}

async function check(ctx, id, area, fn) {
  progress("check_start", ctx, id)
  const nativeReceiptTrace = ctx.nativeReceiptTrace
  if (nativeReceiptTrace) nativeReceiptTrace.enterCase(ctx, id)
  const started = performance.now()
  let ok = true
  let error = null
  let value
  try {
    value = await fn()
  } catch (caught) {
    ok = false
    error = caught instanceof Error ? caught.message : String(caught)
  }
  const ms = performance.now() - started
  progress("check_end", ctx, id)
  if (nativeReceiptTrace) nativeReceiptTrace.finishCase(ctx, id, ok)
  const known = knownReason(ctx.host, id)
  results.push({ repeat: ctx.repeat, host: ctx.host, id, area, ok, ms, error, known })
  const mark = ok ? (known ? "FIXED" : "ok  ") : known ? "KNOWN" : "FAIL"
  if (!ok || known || process.env.DESK_BLACKBOX_VERBOSE) console.log(`  ${mark} ${ctx.host} ${id} (${Math.round(ms)} ms)${error ? `: ${error.slice(0, 400)}` : ""}`)
  return ok ? value : undefined
}

function metric(ctx, name, value, unit) {
  if (value === null || value === undefined || Number.isNaN(value)) return
  metrics.push({ repeat: ctx.repeat, host: ctx.host, name, value, unit })
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const samePath = (a, b) => {
  try { return fs.realpathSync(a).toLowerCase() === fs.realpathSync(b).toLowerCase() } catch { return false }
}

// A plain error: something a person can read. No stack frames, no "undefined"/"[object Object]", short.
function assertPlainError(response, label) {
  const text = response.text ?? ""
  assert(response.isError || /refus|invalid|not found|missing|required|must|error/iu.test(text), `${label}: expected a refusal, got ${text.slice(0, 200)}`)
  assert(text.length > 0, `${label}: the error has no text`)
  assert(!/\n\s+at .+\(.+:\d+:\d+\)/u.test(text) && !/at file:\/\//u.test(text), `${label}: the error shows a stack trace`)
  assert(!/\[object Object\]|\bundefined\b|TypeError|ReferenceError/u.test(text), `${label}: the error is not plain: ${text.slice(0, 200)}`)
}

// ---- host launch from the shipped config ----

function expand(value, vars) {
  return typeof value === "string" ? value.replace(/\$\{([A-Z_]+)\}/gu, (whole, name) => (name in vars ? vars[name] : whole)) : value
}

/** The MCP server entry from the host's MCP config, expanded the way the host expands it. */
function serverLaunch(world, serverName) {
  const desk = world.plugins.desk
  const configFile = world.host === "copilot" ? ".mcp.copilot.json" : readJson(path.join(desk, ".claude-plugin", "plugin.json")).mcpServers
  const config = readJson(path.join(desk, configFile)).mcpServers[serverName]
  assert(config !== undefined, `${configFile} declares no ${serverName} server`)
  const vars = world.host === "copilot" ? { COPILOT_PLUGIN_ROOT: desk, PLUGIN_ROOT: desk } : { CLAUDE_PLUGIN_ROOT: desk }
  const env = { ...world.env, ...Object.fromEntries(Object.entries(config.env ?? {}).map(([key, value]) => [key, expand(value, vars)])) }
  let cwd
  if (world.host === "copilot") {
    // Copilot starts its MCP servers in the plugin's own folder and hands them only the session id.
    cwd = desk
    env.COPILOT_AGENT_SESSION_ID = world.sessionId
  } else {
    // Claude Code starts plugin servers in the project folder with the plugin root in the environment.
    cwd = config.cwd && config.cwd !== "." ? path.resolve(world.desk, config.cwd) : world.desk
    env.CLAUDE_PLUGIN_ROOT = desk
    env.CLAUDE_PROJECT_DIR = world.desk
    if (world.pluginData) env.CLAUDE_PLUGIN_DATA = world.pluginData
    env.CLAUDECODE = "1"
  }
  return { command: config.command, args: (config.args ?? []).map((arg) => expand(arg, vars)), cwd, env }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

function hookEnv(world, pluginRoot) {
  const env = { ...world.env }
  if (world.host === "copilot") {
    env.PLUGIN_ROOT = pluginRoot
    env.COPILOT_AGENT_SESSION_ID = world.sessionId
  } else {
    env.CLAUDE_PLUGIN_ROOT = pluginRoot
    env.CLAUDE_PROJECT_DIR = world.desk
    if (world.pluginData) env.CLAUDE_PLUGIN_DATA = world.pluginData
    env.CLAUDECODE = "1"
  }
  return env
}

function hookManifest(world, plugin) {
  const root = world.plugins[plugin]
  if (world.host === "copilot") {
    const manifest = readJson(path.join(root, "plugin.json")).hooks
    return manifest ? path.join(root, manifest) : null
  }
  const declared = readJson(path.join(root, ".claude-plugin", "plugin.json")).hooks
  const file = declared ? path.join(root, declared) : path.join(root, "hooks", "hooks.json")
  return fs.existsSync(file) ? file : null
}

const EVENTS = {
  copilot: { start: "sessionStart", prompt: "userPromptSubmitted", postTool: "postToolUse", stop: "agentStop", end: "sessionEnd", subagent: "subagentStart" },
  claude: { start: "SessionStart", prompt: "UserPromptSubmit", postTool: "PostToolUse", stop: "Stop", end: "SessionEnd", subagent: "SubagentStart" },
}

function payloadFor(world, event, extra = {}) {
  if (world.host === "copilot") return { sessionId: world.sessionId, timestamp: Date.now(), cwd: world.desk, ...extra }
  return { session_id: world.sessionId, transcript_path: path.join(claudeConfigDir(world.home), "projects", "t.jsonl"), cwd: world.desk, hook_event_name: event, ...extra }
}

/** Run every hook of one event across the installed plugin set; returns { plugin: result }. */
async function runEvent(world, event, extra = {}, plugins = ["desk", "superpowers", "plain-language"]) {
  const outputs = {}
  for (const plugin of plugins) {
    const manifest = hookManifest(world, plugin)
    if (manifest === null) continue
    const entries = hookEntries({ host: world.host, pluginRoot: world.plugins[plugin], manifestPath: manifest, event })
    for (const [index, entry] of entries.entries()) {
      const result = await runHook(entry, { env: hookEnv(world, world.plugins[plugin]), cwd: world.desk, payload: payloadFor(world, event, extra) })
      outputs[`${plugin}#${index}`] = { ...result, entry }
    }
  }
  return outputs
}

function assertHookOk(result, label) {
  assert(!result.timedOut, `${label} timed out after ${Math.round(result.ms)} ms`)
  assert(result.code === 0, `${label} exited ${result.code}: ${result.stderr.slice(0, 300)}`)
  assert(!result.overBudget, `${label} took ${Math.round(result.ms)} ms, over its ${result.entry.timeoutMs} ms manifest timeout`)
  const text = result.stdout.trim()
  if (text !== "" && text.startsWith("{")) JSON.parse(text)
}

// ---- the per-host session ----

const EXPECTED_DESK_TOOLS = (pluginRoot) => {
  // The launcher in the Claude config carries the full tool list it answers with when Desk cannot start: shipped data, not source.
  const launcher = readJson(path.join(pluginRoot, ".mcp.claude-codex.json")).mcpServers.desk.args.join(" ")
  return JSON.parse(launcher.match(/names=(\[[^\]]+\])/u)[1].replace(/'/gu, '"'))
}

async function waitFor(fn, { timeoutMs, intervalMs = 250, label }) {
  const started = performance.now()
  let last
  while (performance.now() - started < timeoutMs) {
    last = await fn()
    if (last?.done) return { ...last, ms: performance.now() - started }
    await sleep(intervalMs)
  }
  throw new Error(`${label} not reached within ${timeoutMs} ms; last: ${JSON.stringify(last?.detail ?? last).slice(0, 400)}`)
}

function resultPaths(response) {
  const json = response.json ?? {}
  const list = json.results ?? json.matches ?? json.items ?? json.docs ?? json.chain ?? []
  return Array.isArray(list) ? list.map((item) => String(item.path ?? item.doc_path ?? item.file ?? "")) : []
}

async function hostSession(options, host, repeat, shared) {
  const ctx = { host, repeat }
  progress("install", ctx)
  if (shared.nativeReceiptTrace) ctx.nativeReceiptTrace = shared.nativeReceiptTrace
  const root = path.join(shared.tempRoot, `r${repeat}-${host}`)
  fs.mkdirSync(root, { recursive: true })
  const home = makeHome(root)
  // The registry this machine's npm uses (a network may block the public one); only the address, never credentials.
  if (shared.npmRegistry) fs.writeFileSync(path.join(home, ".npmrc"), `registry=${shared.npmRegistry}\n`)
  const env = personEnv(home)
  const world = { host, root, home, env, sessionId: randomUUID() }

  console.log(`[${host} #${repeat}] installing and building the desk in ${root}`)
  world.plugins = installPlugins({ host, home, pluginsSource: options.plugins })
  Object.assign(world, makeDesk({ root, env }))
  if (host === "claude") {
    // Claude Code passes its plugin data folder and the project folder to the server and hooks. This person also has a saved
    // binding to a different desk, so a session opened in the project desk must still bind the project desk, as Copilot does.
    const savedDesk = path.join(root, "saved-desk")
    for (const dir of ["_meta", "_archive"]) fs.mkdirSync(path.join(savedDesk, dir), { recursive: true })
    world.pluginData = path.join(claudeConfigDir(home), "plugins", "data", "desk-ourostack")
    fs.mkdirSync(world.pluginData, { recursive: true })
    fs.writeFileSync(path.join(world.pluginData, "desk.activation.json"), JSON.stringify({ schema_version: 1, desk: { root: savedDesk } }))
  }

  // Warm caches a person would already have after their first day: the downloaded search model and browser driver.
  const stateDir = deskStateDir(home)
  const seeded = { model: false, browser: false }
  if (options.cacheDir) {
    const filled = (dir) => fs.existsSync(dir) && fs.readdirSync(dir).length > 0
    seeded.model = filled(path.join(options.cacheDir, "embedding-model")) && copyTree(path.join(options.cacheDir, "embedding-model"), path.join(world.desk, ".state", "embedding-model"))
    seeded.browser = filled(path.join(options.cacheDir, "browser")) && copyTree(path.join(options.cacheDir, "browser"), path.join(stateDir, "browser"))
  }
  world.seeded = seeded
  shared.lastSeeded = seeded

  await installLayoutChecks(ctx, world, shared)
  await sessionStartHooks(ctx, world, shared)
  const session = await deskServer(ctx, world, shared)
  if (session) {
    try {
      await deskTools(ctx, world, session, shared, options)
      await bootScript(ctx, world)
    } finally {
      progress("close_desk", ctx)
      const info = await session.close()
      metric(ctx, "desk_server_peak_rss_mib", session.rss.peakKiB / 1024, "MiB")
      await check(ctx, "desk_server.exits_on_stdin_close", "mcp", () => assert(!info.forced, `the server needed a signal to exit (${JSON.stringify(info)})`))
    }
  }
  if (options.browser) await webServer(ctx, world, options)
  await endHooks(ctx, world)
  await check(ctx, "git.sync_end_pushes_or_records", "git", async () => {
    const local = git(world.desk, ["rev-parse", "HEAD"], env)
    const changes = uncommittedChanges(world.desk, env)
    assert(!changes, changes)
    const remoteHead = git(world.root, ["--git-dir", world.remote, "rev-parse", "main"], env)
    shared.unpushed[host] = remoteHead !== local
  })

  // Keep the warm caches for the next run.
  progress("save_cache", ctx)
  if (options.cacheDir && !seeded.model) {
    for (const dir of [path.join(world.desk, ".state"), stateDir]) {
      if (copyTree(path.join(dir, "embedding-model"), path.join(options.cacheDir, "embedding-model"))) break
    }
  }
  if (options.cacheDir && options.browser && !seeded.browser) {
    const browserDir = path.join(stateDir, "browser")
    if (fs.existsSync(browserDir)) {
      fs.mkdirSync(path.join(options.cacheDir, "browser"), { recursive: true })
      for (const entry of fs.readdirSync(browserDir)) {
        if (/context/iu.test(entry)) continue
        copyTree(path.join(browserDir, entry), path.join(options.cacheDir, "browser", entry))
      }
    }
  }
}

// ---- install layout ----

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text)
  if (!match) return null
  const fields = {}
  for (const line of match[1].split(/\r?\n/u)) {
    const field = /^([A-Za-z_-]+):\s*(.*)$/u.exec(line)
    if (field) fields[field[1]] = field[2].replace(/^["']|["']$/gu, "")
  }
  return fields
}

function skillNames(skillsDir) {
  if (!fs.existsSync(skillsDir)) return []
  return fs.readdirSync(skillsDir).filter((name) => fs.existsSync(path.join(skillsDir, name, "SKILL.md"))).sort()
}

async function installLayoutChecks(ctx, world, shared) {
  const { host, plugins } = world
  const desk = plugins.desk
  const skills = []
  const agents = []
  if (host === "copilot") {
    await check(ctx, "install.manifest_paths_exist", "install", () => {
      const manifest = readJson(path.join(desk, "plugin.json"))
      for (const key of ["agents", "skills", "hooks", "extensions", "mcpServers"]) {
        if (manifest[key] === undefined) continue
        assert(fs.existsSync(path.join(desk, manifest[key])), `plugin.json ${key} points at ${manifest[key]}, which is not installed`)
      }
      for (const [name, dep] of Object.entries(manifest.activation?.copilot?.dependencies ?? {})) {
        const depManifest = readJson(path.join(plugins[name], "plugin.json"))
        assert(depManifest.version === dep.version, `${name} is installed at ${depManifest.version} but Desk declares ${dep.version}`)
        if (depManifest.hooks) assert(fs.existsSync(path.join(plugins[name], depManifest.hooks)), `${name} hooks file is not installed`)
      }
      for (const [id, target] of Object.entries(manifest.activation?.copilot?.targets ?? {})) {
        assert(fs.existsSync(path.join(desk, target.source)), `${id} source ${target.source} is not installed`)
      }
    })
    await check(ctx, "install.skills_and_agents_load", "install", () => {
      const manifest = readJson(path.join(desk, "plugin.json"))
      for (const name of ["desk", ...Object.keys(manifest.activation?.copilot?.dependencies ?? {})]) {
        const depManifest = readJson(path.join(plugins[name], "plugin.json"))
        for (const skill of skillNames(path.join(plugins[name], depManifest.skills ?? "skills"))) skills.push(`${name}:${skill}`)
      }
      const agentDir = path.join(desk, manifest.agents)
      for (const file of fs.readdirSync(agentDir).filter((f) => f.endsWith(".agent.md"))) {
        const fields = frontmatter(fs.readFileSync(path.join(agentDir, file), "utf8"))
        assert(fields?.description, `${file} has no description in its frontmatter`)
        agents.push(fields.name ?? file.replace(/\.agent\.md$/u, ""))
      }
    })
  } else {
    await check(ctx, "install.manifest_paths_exist", "install", () => {
      const manifest = readJson(path.join(desk, ".claude-plugin", "plugin.json"))
      assert(fs.existsSync(path.join(desk, manifest.skills)), "skills folder is not installed")
      assert(fs.existsSync(path.join(desk, manifest.mcpServers)), "MCP config is not installed")
      for (const agent of manifest.agents) assert(fs.existsSync(path.join(desk, agent)), `agent ${agent} is not installed`)
      assert(fs.existsSync(path.join(desk, "hooks", "hooks.json")), "hooks/hooks.json is not installed")
      for (const dep of manifest.dependencies ?? []) {
        const depManifest = readJson(path.join(plugins[dep.name], ".claude-plugin", "plugin.json"))
        const [major, minor] = dep.version.replace(/^\^/u, "").split(".").map(Number)
        const [haveMajor, haveMinor] = depManifest.version.split(".").map(Number)
        assert(haveMajor === major && haveMinor >= minor, `${dep.name} ${depManifest.version} does not satisfy ${dep.version}`)
      }
    })
    await check(ctx, "install.skills_and_agents_load", "install", () => {
      const manifest = readJson(path.join(desk, ".claude-plugin", "plugin.json"))
      for (const name of ["desk", ...(manifest.dependencies ?? []).map((dep) => dep.name)]) {
        const depManifest = readJson(path.join(plugins[name], ".claude-plugin", "plugin.json"))
        for (const skill of skillNames(path.join(plugins[name], depManifest.skills ?? "skills"))) skills.push(`${name}:${skill}`)
      }
      for (const agent of manifest.agents) {
        const fields = frontmatter(fs.readFileSync(path.join(desk, agent), "utf8"))
        assert(fields?.description, `${agent} has no description in its frontmatter`)
        agents.push(fields.name ?? path.basename(agent, ".md"))
      }
    })
  }
  await check(ctx, "install.skill_frontmatter", "install", () => {
    for (const qualified of skills) {
      const [plugin, skill] = qualified.split(":")
      const fields = frontmatter(fs.readFileSync(path.join(plugins[plugin], "skills", skill, "SKILL.md"), "utf8"))
      assert(fields?.name && fields?.description !== undefined, `${qualified} SKILL.md lacks name or description frontmatter`)
    }
  })
  shared.surface[host] = { skills: [...new Set(skills)].sort(), agents: [...new Set(agents)].sort() }
}

// ---- hooks ----

async function sessionStartHooks(ctx, world, shared) {
  const events = EVENTS[world.host]
  const outputs = await check(ctx, "hook.session_start.runs", "hooks", async () => {
    const started = performance.now()
    let prompt = {}
    // Copilot runs userPromptSubmitted before sessionStart on a new session.
    if (world.host === "copilot") prompt = await runEvent(world, events.prompt, { prompt: "hello" }, ["desk"])
    const outputs = await runEvent(world, events.start, world.host === "copilot" ? { source: "new", initialPrompt: "hello" } : { source: "startup" })
    metric(ctx, "session_start_hooks_ms", performance.now() - started, "ms")
    for (const [key, result] of Object.entries({ ...outputs, ...Object.fromEntries(Object.entries(prompt).map(([k, v]) => [`prompt:${k}`, v])) })) assertHookOk(result, key)
    return { outputs, prompt }
  })
  if (!outputs) return
  const deskStart = outputs.outputs["desk#0"]
  const context = hookContext(deskStart?.stdout ?? "")
  shared.hooks[world.host] = { startContext: context, startMs: deskStart?.ms, pluginRoot: world.plugins.desk }
  metric(ctx, "desk_session_start_hook_ms", deskStart?.ms, "ms")
  metric(ctx, "desk_session_start_context_chars", context.length, "chars")
  await check(ctx, "hook.session_start.boot_direction", "hooks", () => {
    const head = context.slice(0, 2000)
    assert(context.length > 0, "the Desk session start gave the host no context")
    assert(head.includes(world.desk) || head.includes(fs.realpathSync(world.desk)) || head.includes(world.desk.split(path.sep).join("/")), `the first 2 KB do not name the bound desk ${world.desk}: ${head.slice(0, 400)}`)
    assert(/Desk runs the session boot itself|Desk boot \(Desk ran it/u.test(head), "the first 2 KB do not say that Desk runs the boot or give its result")
    assert(context.includes("Desk RFC:"), "the context lacks the RFC pointer line")
  })
  await check(ctx, "hook.session_start.no_flood", "hooks", () => {
    // Claude Code shows only a 2 KB preview of context past 10,000 characters; both hosts get the same budget.
    assert(context.length <= 10000, `the Desk session start context is ${context.length} characters, over the 10,000 a host shows in full`)
  })
  await check(ctx, "hook.session_start.plain_language_silent", "hooks", () => {
    const plain = Object.entries(outputs.outputs).find(([key]) => key.startsWith("plain-language#"))
    const superpowers = Object.entries(outputs.outputs).find(([key]) => key.startsWith("superpowers#"))
    assert(!plain, "plain-language still injects its contract at session start")
    assert(superpowers && /superpowers/iu.test(hookContext(superpowers[1].stdout) || superpowers[1].stdout), "superpowers gave no context")
  })
  if (world.host === "copilot") {
    await check(ctx, "hook.prompt.first_prompt_directs_boot", "hooks", () => {
      const first = hookContext(outputs.prompt["desk#0"].stdout)
      assert(first.length > 0, "the first prompt got no boot direction")
    })
    // A boot that was still running at the first prompt is delivered once, at the next prompt; after that every prompt is quiet.
    await check(ctx, "hook.prompt.later_prompts_quiet", "hooks", async () => {
      const prompt = async (text) => {
        const again = await runEvent(world, EVENTS.copilot.prompt, { prompt: text }, ["desk"])
        assertHookOk(again["desk#0"], text)
        return hookContext(again["desk#0"].stdout)
      }
      const second = await prompt("and again")
      assert(second === "" || /Desk boot \(Desk ran it/u.test(second), `a later prompt repeated the boot direction: ${second.slice(0, 200)}`)
      const third = await prompt("and once more")
      assert(third === "", `a prompt after the boot was delivered repeated it: ${third.slice(0, 200)}`)
    })
  }
}

async function postToolHooks(ctx, world, call) {
  if (world.host !== "copilot") return
  const event = EVENTS.copilot.postTool
  const pluginRoot = world.plugins.desk
  const status = () => call("desk_status", { detail: true }, 2000)
  const launch = (entry, skill) => runHook(entry, {
    env: hookEnv(world, pluginRoot), cwd: world.desk,
    payload: payloadFor(world, event, {
      toolName: "skill", toolArgs: JSON.stringify({ skill }),
      toolResult: { resultType: "success", textResultForLlm: 'Skill "brainstorming" loaded successfully. Follow the instructions in the skill context.' },
    }),
  })
  const options = { repeat: ctx.repeat, samples: skillIntakeHooks, launch, status, entries: [] }
  await check(ctx, "hook.post_tool.skill_intake_context", "hooks", async () => {
    options.entries = hookEntries({ host: world.host, pluginRoot, manifestPath: hookManifest(world, "desk"), event })
    await measureSkillIntake(options)
  })

  let removeNote
  await check(ctx, "hook.post_tool.skill_intake_reindex", "hooks", async () => {
    removeNote = stageIndexNote(world)
    const response = await call("desk_doctor", { reindex: true }, 45000).catch(() => null)
    assert(response && !response.isError, "Could not reindex the synthetic note")
    await measureSkillIntake({ ...options, phase: "reindex", initial: response.json?.search })
  })
  await check(ctx, "hook.post_tool.skill_intake_idle", "hooks", async () => {
    try {
      const { search } = await waitFor(async () => {
        const { search, counts } = await observeIntakeStatus(status)
        return { done: counts && counts.ready === counts.total, search, detail: counts ?? "unknown" }
      }, { timeoutMs: 10000, label: "all synthetic sections ready" })
      await measureSkillIntake({ ...options, phase: "idle", initial: search })
    } finally {
      removeNote?.()
    }
  })
}

async function endHooks(ctx, world) {
  const events = EVENTS[world.host]
  await check(ctx, "hook.stop.runs", "hooks", async () => {
    const out = await runEvent(world, events.stop, world.host === "claude" ? { stop_hook_active: false } : {}, ["desk"])
    for (const [key, result] of Object.entries(out)) assertHookOk(result, key)
    metric(ctx, "stop_hook_ms", Math.max(...Object.values(out).map((r) => r.ms)), "ms")
  })
  await check(ctx, "hook.session_end.runs", "hooks", async () => {
    const out = await runEvent(world, events.end, world.host === "claude" ? { reason: "exit" } : { reason: "complete" }, ["desk"])
    // One command per host: session-end.cjs runs the factory capture and the unpushed check in one detached worker.
    assert(Object.keys(out).length === 1, `expected one Desk session-end hook, got ${Object.keys(out).length}`)
    for (const [key, result] of Object.entries(out)) assertHookOk(result, key)
    metric(ctx, "session_end_hooks_ms", Object.values(out).reduce((sum, r) => sum + r.ms, 0), "ms")
  })
}

// ---- the Desk MCP server ----

async function deskServer(ctx, world, shared) {
  return check(ctx, "desk_server.handshake", "mcp", async () => {
    const launch = serverLaunch(world, "desk")
    const measuredLaunch = nativeReceiptLaunch(launch, process.env)
    const session = new McpSession({ ...measuredLaunch, name: `${world.host} desk`,
      ...(shared.nativeReceiptTrace ? { nativeReceiptTrace: shared.nativeReceiptTrace.session(ctx) } : {}) })
    try {
      await session.handshake(world.host === "copilot" ? "github-copilot-cli" : "claude-code")
    } catch (error) {
      await session.close()
      throw error
    }
    metric(ctx, "desk_server_cold_start_ms", session.toolsListMs, "ms")
    metric(ctx, "desk_server_initialize_ms", session.initializeMs, "ms")
    shared.tools[world.host] = session.tools.map((tool) => ({ name: tool.name, inputSchema: tool.inputSchema })).sort((a, b) => a.name.localeCompare(b.name))
    return session
  })
}

async function deskTools(ctx, world, session, shared, options) {
  const call = (name, args, timeoutMs) => session.call(name, args, timeoutMs)
  const { desk, env } = world
  const exists = (rel) => fs.existsSync(path.join(desk, rel))
  const read = (rel) => fs.readFileSync(path.join(desk, rel), "utf8")
  const lastCommitFiles = () => git(desk, ["show", "--name-only", "--format=", "HEAD"], env)

  await check(ctx, "desk_server.lists_every_tool", "mcp", () => {
    const expected = EXPECTED_DESK_TOOLS(world.plugins.desk).sort()
    const names = session.tools.map((tool) => tool.name).sort()
    assert(JSON.stringify(names) === JSON.stringify(expected), `tools differ: got ${names.join(",")}`)
    for (const tool of session.tools) assert(tool.description?.length > 20 && tool.inputSchema?.type === "object", `${tool.name} lacks a description or an object schema`)
  })

  const ready = await check(ctx, "desk_status.ready", "mcp", async () => {
    const result = await waitFor(async () => {
      const status = await call("desk_status", {})
      // "ready" with detail_pending is documented: the root and search details are still loading.
      return { done: status.json?.state === "ready" && status.json?.detail_pending !== true && Boolean(status.json?.root?.path), detail: status.json ?? status.text }
    }, { timeoutMs: 60000, label: "desk_status ready" })
    metric(ctx, "desk_ready_ms", performance.now() - session.started, "ms")
    const status = await call("desk_status", {})
    assert(samePath(status.json.root.path, desk), `desk_status bound ${status.json.root.path}, not the session's desk ${desk}: ${JSON.stringify(status.json).slice(0, 900)}`)
    return result
  })
  if (!ready) return

  await check(ctx, "desk_status.detail", "mcp", async () => {
    const status = await call("desk_status", { detail: true })
    assert(!status.isError && status.json?.state === "ready", `detail status: ${status.text.slice(0, 200)}`)
    const version = readJson(path.join(world.plugins.desk, "plugin.json")).version
    const compact = await call("desk_status", {})
    const reported = compact.json?.plugin_version ?? status.json.runtime?.plugin_version ?? status.json.activation?.plugin_version
    assert(reported === version, `desk_status reports plugin_version ${JSON.stringify(reported)}, not the installed ${version}; compact: ${compact.text.slice(0, 300)}; runtime: ${JSON.stringify(status.json.runtime).slice(0, 300)}`)
  })
  await check(ctx, "desk_doctor.healthy", "mcp", async () => {
    const doctor = await call("desk_doctor", {})
    assert(!doctor.isError, `desk_doctor errored: ${doctor.text.slice(0, 300)}`)
    assert(/healthy|ready|ok/iu.test(doctor.text), `desk_doctor does not report a healthy runtime: ${doctor.text.slice(0, 300)}`)
    const preview = await call("desk_doctor", { format: "preview" })
    assert(!preview.isError, `desk_doctor preview errored: ${preview.text.slice(0, 300)}`)
  })
  await check(ctx, "desk_skill.lists_and_reads", "mcp", async () => {
    const list = await call("desk_skill", {})
    assert(!list.isError, list.text.slice(0, 200))
    for (const skill of shared.surface[world.host].skills.filter((s) => s.startsWith("desk:")).map((s) => s.slice(5))) {
      assert(list.text.includes(skill), `desk_skill does not list ${skill}`)
    }
    const one = await call("desk_skill", { name: "task-lifecycle" })
    const body = fs.readFileSync(path.join(world.plugins.desk, "skills", "task-lifecycle", "SKILL.md"), "utf8")
    const line = body.split("\n").find((l) => l.length > 40 && !l.startsWith("---") && !l.includes(":"))
    assert(!one.isError && one.text.includes(line.trim().slice(0, 30)), "desk_skill task-lifecycle did not return the skill's text")
    const missing = await call("desk_skill", { name: "no-such-skill" })
    assertPlainError(missing, "unknown skill")
  })

  // Tracks.
  await check(ctx, "track_create.writes_and_commits", "tools", async () => {
    const created = await call("track_create", { slug: "search-quality", title: "Search quality", scope: "making desk search find the right notes; not the browser" })
    assert(!created.isError, created.text.slice(0, 300))
    assert(exists("search-quality/track.md"), "search-quality/track.md was not written")
    assert(lastCommitFiles().includes("search-quality/track.md"), "track_create did not commit the track card")
    const second = await call("track_create", { slug: "garden-planning", title: "Garden planning", scope: "planting and watering plans; not travel" })
    assert(!second.isError && exists("garden-planning/track.md"), second.text.slice(0, 300))
  })
  await check(ctx, "track_update.appends", "tools", async () => {
    const updated = await call("track_update", { slug: "search-quality", body_append: "\n## Notes\n\nThe ranking favours recent cards.\n" })
    assert(!updated.isError, updated.text.slice(0, 300))
    assert(read("search-quality/track.md").includes("ranking favours recent cards"), "track_update did not write the body")
  })
  await check(ctx, "track_update.moves", "tools", async () => {
    const renamed = await call("track_update", { slug: "garden-planning", rename_to: "garden-schedule" })
    assert(!renamed.isError, renamed.text.slice(0, 300))
    assert(exists("garden-schedule/track.md") && !exists("garden-planning"), "track_update did not move the track")
  })

  // Tasks.
  const token = `zephyrquartz${ctx.repeat}`
  await check(ctx, "task_create.writes", "tools", async () => {
    const created = await call("task_create", { track: "search-quality", slug: "rank-recent-cards-higher", title: "Rank recent cards higher", body: `## Goal\n\nMake recent cards rank higher; marker ${token}.\n` })
    assert(!created.isError, created.text.slice(0, 400))
    assert(exists("search-quality/rank-recent-cards-higher/task.md"), "task.md was not written")
    const card = read("search-quality/rank-recent-cards-higher/task.md")
    assert(/schema_version:\s*1/u.test(card) && card.includes(token), "task.md lacks its frontmatter or body")
    world.createdTask = true
    const other = await call("task_create", { track: "search-quality", slug: "drop-stale-index-files", title: "Drop stale index files" })
    assert(!other.isError, other.text.slice(0, 300))
    const third = await call("task_create", { track: "garden-schedule", slug: "water-the-tomatoes", title: "Water the tomatoes" })
    assert(!third.isError, third.text.slice(0, 300))
  })
  await check(ctx, "task_update.note_and_next_step", "tools", async () => {
    const updated = await call("task_update", { track: "search-quality", slug: "rank-recent-cards-higher", status: "processing", note: "Measured the current ranking.", next_step: "Try a recency boost." })
    assert(!updated.isError, updated.text.slice(0, 400))
    const card = read("search-quality/rank-recent-cards-higher/task.md")
    assert(card.includes("Measured the current ranking.") && card.includes("Try a recency boost."), "task_update did not record the note and next step")
  })
  await check(ctx, "task_focus.reads_card", "tools", async () => {
    const focused = await call("task_focus", { track: "search-quality", slug: "rank-recent-cards-higher" })
    assert(!focused.isError, focused.text.slice(0, 300))
    assert(focused.json?.next_step?.includes("recency boost") || focused.text.includes("recency boost"), "task_focus did not return the next step")
    const cleared = await call("task_focus", { clear: true })
    assert(!cleared.isError, cleared.text.slice(0, 300))
  })
  await check(ctx, "task_update.renames", "tools", async () => {
    const moved = await call("task_update", { track: "search-quality", slug: "drop-stale-index-files", to_slug: "remove-stale-index-files" })
    assert(!moved.isError, moved.text.slice(0, 300))
    assert(exists("search-quality/remove-stale-index-files/task.md") && !exists("search-quality/drop-stale-index-files"), "task_update did not move the card")
  })
  await check(ctx, "task_archive.cancelled", "tools", async () => {
    const archived = await call("task_archive", { track: "search-quality", slug: "remove-stale-index-files", outcome: "cancelled" })
    assert(!archived.isError, archived.text.slice(0, 300))
    assert(exists("search-quality/_archive/remove-stale-index-files/task.md") && !exists("search-quality/remove-stale-index-files"), "task_archive did not move the card into _archive")
  })
  await check(ctx, "task_signoff.refuses_undelivered", "tools", async () => {
    const signoff = await call("task_signoff", { track: "garden-schedule", slug: "water-the-tomatoes", outcome: "accepted" })
    assertPlainError(signoff, "signoff of an undelivered task")
    assert(!read("garden-schedule/water-the-tomatoes/task.md").includes("signoff:") || !/accepted/u.test(read("garden-schedule/water-the-tomatoes/task.md")), "a refused signoff still wrote the card")
  })

  // Friction, lessons, improvements.
  await check(ctx, "friction_add.setup", "tools", async () => {
    const added = await call("friction_add", { body: "The search index rebuild blocked the session for a minute." })
    assert(!added.isError, added.text.slice(0, 300))
    const noted = added.json.path
    assert(noted.startsWith("_meta/_friction/") && read(noted).includes("blocked the session for a minute"), "friction_add did not write the entry's file in _meta/_friction/")
  })
  await check(ctx, "friction_add.system_opens_card", "tools", async () => {
    const added = await call("friction_add", { about: "system", title: "Boot output repeats the task list", body: "The boot listed every task twice.", friction_class: "skill" })
    if (added.isError) return assert(/was not filed/u.test(added.text) && /sign in/u.test(added.text), `system friction failed without saying the issue was not filed: ${added.text.slice(0, 300)}`)
    assert(/improvement|card|key/iu.test(added.text), `system friction did not report its improvement card: ${added.text.slice(0, 300)}`)
  })
  await check(ctx, "lesson_add.writes", "tools", async () => {
    const added = await call("lesson_add", { scope: "personal", topic: "Search ranking", body: "Recency matters more than length." })
    assert(!added.isError, added.text.slice(0, 300))
    assert(added.json?.in_effect === true, `lesson_add did not say the lesson is in effect: ${added.text.slice(0, 300)}`)
    assert(exists("LESSONS.md") && read("LESSONS.md").includes("- **Search ranking.** Recency matters"), "lesson_add did not write the lesson onto the LESSONS.md shelf")
    assert(!exists("AGENTS.md") || !read("AGENTS.md").includes("Search ranking"), "lesson_add wrote a personal lesson into AGENTS.md")
    world.lessonWritten = true
  })
  await check(ctx, "lesson_add.read_through_task_focus", "tools", async () => {
    const focused = await call("task_focus", { track: "search-quality", slug: "rank-recent-cards-higher" })
    assert(!focused.isError, focused.text.slice(0, 300))
    assert(focused.text.includes("Recency matters more than length"), "task_focus did not return the shelved personal lesson")
    await call("task_focus", { clear: true })
  })
  await check(ctx, "lesson_add.desk_needs_owner", "tools", async () => {
    const refused = await call("lesson_add", { scope: "desk", topic: "Search ranking", body: "Recency matters more than length." })
    assert(refused.isError || /owner/u.test(refused.text), `a desk lesson with no owner was not refused: ${refused.text.slice(0, 300)}`)
  })
  let card
  await check(ctx, "improvement_open.opens", "tools", async () => {
    const opened = await call("improvement_open", { source: "friction_candidate", id: "0123456789abcdef".repeat(2), evidence: ["fingerprint:abcdef0123456789"] })
    assert(!opened.isError && opened.json?.status === "ok", `improvement_open: ${opened.text.slice(0, 300)}`)
    card = opened.json
  })
  await check(ctx, "improvement_next_and_update", "tools", async () => {
    const next = await call("improvement_next", { session: world.sessionId })
    assert(!next.isError || next.json?.status, `improvement_next: ${next.text.slice(0, 300)}`)
    if (next.json?.claim_id) {
      const updated = await call("improvement_update", { key: next.json.key ?? next.json.card?.key, claim_id: next.json.claim_id, state: "open" })
      assert(!updated.isError && updated.json?.status === "updated", `improvement_update: ${updated.text.slice(0, 300)} after improvement_next ${next.text.slice(0, 400)}`)
    } else {
      // Documented refusals carry a status and a one-line meaning.
      assert(typeof next.json?.status === "string" && typeof next.json?.meaning === "string", `improvement_next gave neither a claim nor a documented refusal: ${next.text.slice(0, 300)}`)
      const refused = await call("improvement_update", { key: card?.key ?? "friction_candidate:aaaaaaaaaaaaaaaa", claim_id: randomUUID(), state: "open" })
      assert(refused.json?.status === "refused" || refused.isError, `improvement_update without a claim was not refused: ${refused.text.slice(0, 300)}`)
    }
  })

  // Saving files.
  await check(ctx, "desk_save.commits_exact_paths", "git", async () => {
    fs.mkdirSync(path.join(desk, "search-quality", "rank-recent-cards-higher"), { recursive: true })
    fs.writeFileSync(path.join(desk, "search-quality", "rank-recent-cards-higher", "planning.md"), `# Plan\n\nBoost cards edited this week; planning marker ${token}.\n`)
    fs.writeFileSync(path.join(desk, "garden-schedule", "unsaved.md"), "not saved\n")
    const saved = await call("desk_save", { paths: ["search-quality/rank-recent-cards-higher/planning.md"], message: "Plan the recency boost" })
    assert(!saved.isError, saved.text.slice(0, 300))
    const files = lastCommitFiles()
    assert(files.includes("planning.md") && !files.includes("unsaved.md"), `desk_save committed ${files}`)
    const again = await call("desk_save", { paths: ["search-quality/rank-recent-cards-higher/planning.md"], message: "again" })
    assert(/nothing_to_commit/u.test(again.text), `a second save of an unchanged file did not answer nothing_to_commit: ${again.text.slice(0, 200)}`)
    fs.appendFileSync(path.join(desk, "search-quality", "rank-recent-cards-higher", "task.md"), "\nEdited by hand.\n")
    const card = await call("desk_save", { paths: ["search-quality/rank-recent-cards-higher/task.md"], message: "edit card" })
    assert(!card.isError && /card_note/u.test(card.text) && lastCommitFiles().includes("task.md"), `desk_save of a task card: ${card.text.slice(0, 300)}`)
    for (const [name, text] of Object.entries(NOTES)) fs.writeFileSync(path.join(desk, "garden-schedule", "water-the-tomatoes", name), text)
    const notes = await call("desk_save", { paths: Object.keys(NOTES).map((name) => `garden-schedule/water-the-tomatoes/${name}`), message: "Add notes" })
    assert(!notes.isError && Object.keys(NOTES).every((name) => lastCommitFiles().includes(name)), `desk_save of several notes: ${notes.text.slice(0, 200)}`)
    const outside = await call("desk_save", { paths: ["../outside.md"], message: "escape" })
    assertPlainError(outside, "desk_save outside the desk")
    fs.renameSync(path.join(desk, "garden-schedule", "unsaved.md"), path.join(world.root, "unsaved.md"))
  })

  // Search.
  await check(ctx, "desk_search.exact_word_at_once", "search", async () => {
    const result = await waitFor(async () => {
      const found = await call("desk_search", { query: token })
      return { done: resultPaths(found).some((p) => p.includes("rank-recent-cards-higher")), detail: found.text.slice(0, 300) }
    }, { timeoutMs: 15000, intervalMs: 200, label: "exact-word search finds the new task" })
    metric(ctx, "exact_word_findable_ms", result.ms, "ms")
  })
  await check(ctx, "desk_search.scope_and_filters", "search", async () => {
    const archived = await call("desk_search", { query: "stale index", scope: "archived" })
    assert(!archived.isError, archived.text.slice(0, 200))
    assert(resultPaths(archived).every((p) => p.includes("_archive")), `archived scope returned live paths: ${resultPaths(archived).join(", ")}`)
  })
  await check(ctx, "desk_search.lists_newest", "search", async () => {
    const timeline = await call("desk_search", { limit: 20 })
    assert(!timeline.isError && resultPaths(timeline).length > 0, `desk_search without a query: ${timeline.text.slice(0, 300)}`)
  })
  await check(ctx, "desk_doctor.reindex_converges", "search", async () => {
    const reindex = await call("desk_doctor", { reindex: true }, 45000)
    assert(!reindex.isError, `desk_doctor reindex: ${reindex.text.slice(0, 300)}`)
  })
  await check(ctx, "desk_recall.by_meaning", "search", async () => {
    // No word in common with the garden note: only meaning can find it.
    const result = await waitFor(async () => {
      const recall = await call("desk_recall", { topic: "vegetable plants and irrigation" })
      const paths = resultPaths(recall)
      const { results: _results, ...rest } = recall.json ?? {}
      const semantic = recall.json?.semantic_unavailable !== true && !/exact words|getting ready|preparing/iu.test(JSON.stringify(rest))
      return { done: semantic && paths.slice(0, 3).some((p) => p.includes("gardening")), detail: { paths: paths.slice(0, 3), rest } }
    }, { timeoutMs: repeatWaitMs(results, ctx, "desk_recall.by_meaning", options.semanticTimeoutMs), intervalMs: 1000, label: "meaning-based recall finds the garden note" })
    metric(ctx, "first_meaning_recall_ms", performance.now() - session.started, "ms")
    metric(ctx, "meaning_recall_wait_ms", result.ms, "ms")
  })
  await check(ctx, "desk_status.search_ready_wording", "search", async () => {
    const status = await call("desk_status", { detail: true })
    assert(status.text.includes("Search is ready."), `desk_status does not say "Search is ready." once meaning-based search works: ${status.text.slice(0, 300)}`)
  })

  // Plain errors for bad input.
  await check(ctx, "errors.plain_messages", "errors", async () => {
    assertPlainError(await call("task_create", { track: "search-quality", slug: "Bad Slug!!", title: "x" }), "bad slug")
    assertPlainError(await call("task_create", { track: "search-quality" }), "missing fields")
    assertPlainError(await call("task_update", { track: "search-quality", slug: "no-such-task-here", note: "x" }), "unknown task")
    assertPlainError(await call("no_such_tool", {}), "unknown tool")
  })

  // A name that is hard to find work under is taken, and the answer says what would help.
  await check(ctx, "track_create.shows_a_vague_name", "tools", async () => {
    const vague = await call("track_create", { slug: "misc", title: "Misc", scope: "everything" })
    assert(!vague.isError && exists("misc/track.md"), `track_create did not take the name: ${vague.text.slice(0, 200)}`)
    assert(vague.text.includes("name_note"), `track_create said nothing about a vague name: ${vague.text.slice(0, 200)}`)
  })

  await postToolHooks(ctx, world, call)

  // Git writes reach the remote.
  await check(ctx, "git.commits_reach_remote", "git", async () => {
    const local = git(desk, ["rev-parse", "HEAD"], env)
    const count = Number(git(desk, ["rev-list", "--count", "HEAD"], env))
    assert(count >= 8, `expected the tools to have committed, found ${count} commits`)
    const result = await waitFor(async () => {
      let remoteHead = ""
      try { remoteHead = git(world.root, ["--git-dir", world.remote, "rev-parse", "main"], env) } catch { /* not yet */ }
      return { done: remoteHead === local, detail: { remoteHead, local } }
    }, { timeoutMs: 60000, intervalMs: 500, label: "Desk pushes its commits to the remote" })
    metric(ctx, "push_reaches_remote_ms", result.ms, "ms")
    const clone = path.join(world.root, "readback")
    // Through Git's transport, as every real reader does: a plain local clone hard-links the remote's files and stops if a second push worker is
    // storing the same objects there at that moment.
    git(world.root, ["clone", "-q", "--no-local", world.remote, clone], env)
    assert(fs.existsSync(path.join(clone, "search-quality", "rank-recent-cards-higher", "planning.md")), "the remote clone lacks the saved planning doc")
    assert(fs.existsSync(path.join(clone, "garden-schedule", "track.md")), "the remote clone lacks the renamed track")
    const changes = uncommittedChanges(desk, env)
    assert(!changes, `Before the slow update, ${changes}`)
  })
  await timedOutTaskUpdate(ctx, world, session)
}

// ---- a slow write finished, in its call or by its route_around ----

// route_around's commands are argvs: one argv (strings) or a list of them. They run as given, with no shell.
function argvsOf(field) {
  return typeof field?.[0] === "string" ? [field] : field ?? []
}

function runArgv(argv, env) {
  const answer = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", windowsHide: true, env })
  assert(answer.error === undefined, `${argv[0]} did not run: ${answer.error?.message}`)
  return { argv, status: answer.status, stdout: answer.stdout ?? "" }
}

/**
 * The card's pre-commit hook takes longer than an ordinary Git call. Check the result immediately, then follow the push to the remote.
 * If Desk hands back a route_around, finish it as an agent would: remove the slow hook and run each step's argv in order until the route says to stop.
 */
async function timedOutTaskUpdate(ctx, world, session) {
  const { desk, env } = world
  const track = "search-quality"
  const slug = "rank-recent-cards-higher"
  const card = `${track}/${slug}/task.md`
  const note = "Checked the recency boost against last week's searches."
  async function commitNote() {
    const hooksDir = path.resolve(desk, git(desk, ["rev-parse", "--git-path", "hooks"], env))
    // Desk's guard stays the pre-commit hook; a hook that was there before is chained after it (desk/card-commit-guard.js).
    const guard = path.join(hooksDir, "pre-commit")
    assert(fs.existsSync(guard) && fs.readFileSync(guard, "utf8").includes("desk-card-commit-guard"), "Desk's card guard is not the pre-commit hook, so the slow hook would not run beside it")
    const slow = path.join(hooksDir, "pre-commit.desk-chained")
    const headBefore = git(desk, ["rev-parse", "HEAD"], env)
    fs.writeFileSync(slow, "#!/bin/sh\nsleep 11\n", { mode: 0o755 })
    let timed
    try {
      timed = await session.call("task_update", { track, slug, note }, 60000)
      // `saved` comes while the commit still runs. The same call sent again brings the save's own answer.
      for (let tries = 0; ["saved", "saving", "not_saved"].includes(timed.json?.status) && tries < 3; tries += 1) timed = await session.call("task_update", { track, slug, note }, 60000)
    } finally {
      fs.rmSync(slow, { force: true })
    }
    assert(!timed.isError && ["updated", "already_saved"].includes(timed.json?.status), `task_update did not record the note: ${timed.text.slice(0, 400)}`)
    const commit = timed.json.commit
    const unfinished = commit?.status === "failed" || commit?.status === "unknown"
    if (!unfinished) assert(git(desk, ["rev-parse", "HEAD"], env) !== headBefore, "the slow commit was reported finished but did not land")
    if (unfinished) {
      assert(commit.route_around && typeof commit.route_around === "object", `the unfinished commit carries no route_around: ${JSON.stringify(commit).slice(0, 400)}`)
      assert(Object.keys(timed.json)[0] === "next" && /^The change is on disk but not committed or on the remote yet: run commit\.route_around\.steps now, in order/u.test(timed.json.next), `the answer does not open with the next step: ${timed.text.slice(0, 300)}`)
      assert(!/can't|cannot finish|not in effect/iu.test(timed.text) || commit.route_around, "the result says the change cannot be finished or is not in effect, with no route")
      assert(git(desk, ["rev-parse", "HEAD"], env) === headBefore, "the timed-out commit moved HEAD before the route ran")

      // Run the route as written, as an agent reads it: each step's argv in order; "Only if step N exited X" runs only when step N
      // exited X; "On exit 4 (held) or 5 (unknown): stop" ends the run; "Stop here" ends it too.
      const route = commit.route_around
      const trace = []
      const exits = []
      for (const [index, step] of route.steps.entries()) {
        if (/\bStop here\b/u.test(step.step)) break
        const gate = /^Only if step (\d+) exited (\d+)/u.exec(step.step)
        if (gate && exits[Number(gate[1])] !== Number(gate[2])) continue
        if (index > 0 && /On exit 4 \(held\) or 5 \(unknown\): stop/u.test(route.steps[index - 1].step) && [4, 5].includes(exits[index])) break
        assert(step.tool === undefined, `route step needs a Desk tool call, which this check does not follow: ${step.step.slice(0, 120)}`)
        const ran = argvsOf(step.argv).map((argv) => runArgv(argv, env))
        trace.push(...ran)
        exits[index + 1] = ran.at(-1)?.status
      }
      const committedLocally = argvsOf(route.committed_locally_when.argv).map((argv) => runArgv(argv, env))
      const finished = committedLocally.every((answer) => answer.status === 0)
      const trail = JSON.stringify({ route: trace.map((t) => ({ status: t.status, out: t.stdout.slice(0, 300) })), committedLocally: committedLocally.map((t) => t.status) }).slice(0, 900)
      assert(finished, `the route did not commit the card change; the tool reported ${commit.status} (${commit.reason}); the route stopped: ${trail}`)
    }
  }

  await check(ctx, "task_update.slow_commit_finished", "tools", async () => {
    let changes
    try {
      await commitNote()
      const head = git(desk, ["rev-parse", "HEAD"], env)
      const files = git(desk, ["show", "--name-only", "--format=", head], env).split("\n").filter(Boolean)
      assert(files.length === 1 && files[0] === card, `expected a commit of only ${card}, found:\n${files.join("\n")}`)
      // Never retry the status read: a later push or session cleanup must not mask a dirty checkout.
      changes = uncommittedChanges(desk, env)
      assert(git(desk, ["show", `${head}:${card}`], env).includes(note), "the committed card lacks the progress note")
      assert(fs.readFileSync(path.join(desk, card), "utf8").includes(note), "the card on disk lacks the progress note")
      await waitFor(async () => {
        let remoteHead = ""
        try { remoteHead = git(world.root, ["--git-dir", world.remote, "rev-parse", "main"], env) } catch { /* not yet */ }
        return { done: remoteHead === head, detail: { remoteHead, head } }
      }, { timeoutMs: 60000, intervalMs: 500, label: "the route publishes the card commit to origin's main" })
    } catch (error) {
      changes ??= uncommittedChanges(desk, env)
      if (!changes) throw error
      throw new Error(`${changes}\n${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    assert(!changes, `${changes}\nThe progress note reached origin's main.`)
  })
}

// ---- boot script ----

async function bootScript(ctx, world) {
  await check(ctx, "boot.next_step_no_flood", "boot", async () => {
    const env = hookEnv(world, world.plugins.desk)
    const started = performance.now()
    let output
    try {
      output = execFileSync(process.execPath, [path.join(world.plugins.desk, "mcp", "scripts", "session-boot.js")], { cwd: world.desk, env, encoding: "utf8", timeout: 90000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    } catch (error) {
      throw new Error(`the boot script failed (${error.status}): ${String(error.stderr ?? error.message).slice(0, 400)}`)
    }
    metric(ctx, "boot_ms", performance.now() - started, "ms")
    const lines = output.trim().split(/\r?\n/u)
    metric(ctx, "boot_lines", lines.length, "lines")
    assert(/ready|degraded|setup_required/iu.test(lines[0]), `the first line is not the status line: ${lines[0]}`)
    if (world.createdTask) assert(output.includes("rank-recent-cards-higher"), "the boot does not list the active task")
    assert(!output.includes("remove-stale-index-files"), "the boot lists an archived task")
    metric(ctx, "boot_chars", output.length, "chars")
    world.bootOutput = output
    assert(lines.length <= 200 && output.length <= 20000, `the boot output floods: ${lines.length} lines, ${output.length} characters`)
  })
  // Personal lessons are not printed at boot; they are read on demand through task_focus's shelved_lessons.
  await check(ctx, "boot.leaves_personal_lessons_to_task_focus", "boot", async () => {
    assert(world.lessonWritten, "no personal lesson was recorded earlier in this run")
    assert(typeof world.bootOutput === "string", "the boot did not run")
    assert(!world.bootOutput.includes("Recency matters more than length"), "the boot prints a personal lesson")
  })
}

// ---- the browser server ----

// Short, so that Desk's own server stops while a browser is open.
const BROWSER_IDLE_MS = 3000

async function webServer(ctx, world, options) {
  progress("start_web", ctx)
  const page = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html")
    response.end("<title>Blackbox page</title><button>Press me</button>")
  })
  await new Promise((resolve) => page.listen(0, "127.0.0.1", resolve))
  const url = `http://127.0.0.1:${page.address().port}/`
  const session = await check(ctx, "desk_web.handshake", "browser", async () => {
    const launch = serverLaunch(world, "desk")
    const s = new McpSession({ ...launch, env: { ...browserEnv(world.home, launch.env, { mine: options.mine }), DESK_MCP_IDLE_MS: String(BROWSER_IDLE_MS) }, name: `${world.host} browser` })
    await s.handshake(world.host)
    metric(ctx, "web_server_cold_start_ms", s.toolsListMs, "ms")
    const names = s.tools.map((tool) => tool.name)
    for (const name of ["browser_command", "browser_context"]) assert(names.includes(name), `the Desk server lists no ${name}: ${names}`)
    return s
  })
  if (!session) {
    page.close()
    return
  }
  try {
    for (const browser of options.mine ? ["fresh", "mine"] : ["fresh"]) {
      await check(ctx, `browser.${browser}.open_use_close`, "browser", async () => {
        const started = performance.now()
        // A stall names its step and how long every earlier step took, so a repeat of #763 says where the time went.
        const steps = []
        const step = async (name, run) => {
          const at = performance.now()
          try { return await run() } catch (error) { error.message = `${name} (after ${steps.join(", ") || "no earlier step"}): ${error.message}`; throw error } finally { steps.push(`${name} ${Math.round(performance.now() - at)} ms`) }
        }
        const opened = await step("open", () => session.call("browser_context", { action: "open", browser }, 240000))
        assert(!opened.isError && opened.json?.contextId, `open ${browser}: ${opened.text.slice(0, 400)}`)
        metric(ctx, `browser_${browser}_open_ms`, performance.now() - started, "ms")
        const { contextId } = opened.json
        try {
          const goto = await step("goto", () => session.call("browser_command", { contextId, args: ["goto", url] }, 60000))
          assert(!goto.isError && goto.text.includes("Blackbox page"), `goto: ${goto.text.slice(0, 300)}`)
          const snapshot = await step("snapshot", () => session.call("browser_command", { contextId, args: ["snapshot"] }, 60000))
          assert(/button "Press me"/u.test(snapshot.text), `snapshot: ${snapshot.text.slice(0, 300)}`)
          await step("idle restart", async () => {
            // A call that brings a new child up shows that Desk's server had stopped; the children from before it hold the browser.
            const until = performance.now() + 90000
            let kept = []
            let started = []
            while (started.length === 0) {
              assert(performance.now() < until, `Desk's idle server did not stop: ${kept}`)
              await new Promise((resolve) => setTimeout(resolve, 2 * BROWSER_IDLE_MS))
              kept = await childPids(session.child.pid)
              const status = await session.call("desk_status")
              assert(!status.isError, `desk_status after the idle stop: ${status.text.slice(0, 300)}`)
              const now = await childPids(session.child.pid)
              started = now.filter((pid) => !kept.includes(pid))
              assert(kept.some((pid) => now.includes(pid)), `the browser process did not outlive Desk's idle stop: ${kept}, then ${now}`)
            }
            const page = await session.call("browser_command", { contextId, args: ["snapshot"] }, 60000)
            assert(/button "Press me"/u.test(page.text), `the browser did not outlive Desk's idle stop: ${page.text.slice(0, 300)}`)
          })
        } finally {
          const closed = await step("close", () => session.call("browser_context", { action: "close", contextId }, 60000))
          assert(!closed.isError, `close: ${closed.text.slice(0, 300)}`)
        }
        const after = await session.call("browser_command", { contextId, args: ["snapshot"] }, 30000)
        assertPlainError(after, "a command on a closed browser")
      })
    }
    await check(ctx, "browser.bad_context_plain_error", "errors", async () => {
      assertPlainError(await session.call("browser_command", { contextId: randomUUID(), args: ["snapshot"] }), "unknown contextId")
      assertPlainError(await session.call("browser_context", { action: "explode" }), "bad action")
    })
  } finally {
    progress("close_web", ctx)
    const info = await session.close()
    metric(ctx, "web_server_peak_rss_mib", session.rss.peakKiB / 1024, "MiB")
    await check(ctx, "desk_web.exits_on_stdin_close", "browser", () => assert(!info.forced, `Desk needed a signal to exit after a browser was used (${JSON.stringify(info)})`))
    page.close()
  }
}

// ---- parity ----

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted.length === 0 ? null : sorted[Math.floor((sorted.length - 1) / 2)]
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return null
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
}

// A speed gap fails only when each host has at least this many samples; fewer are reported as informational.
const MIN_SPEED_SAMPLES = 5

function parityChecks(shared, hosts) {
  if (!(hosts.includes("copilot") && hosts.includes("claude"))) return
  const add = (id, ok, detail) => parity.push({ id, ok, detail })
  const [cop, cla] = [shared.tools.copilot, shared.tools.claude]
  if (cop && cla) {
    const copNames = cop.map((t) => t.name)
    const claNames = cla.map((t) => t.name)
    add("tools.same_list", JSON.stringify(copNames) === JSON.stringify(claNames), `copilot ${copNames.length}, claude ${claNames.length}; only claude: ${claNames.filter((n) => !copNames.includes(n)).join(",") || "none"}; only copilot: ${copNames.filter((n) => !claNames.includes(n)).join(",") || "none"}`)
    const differing = cop.filter((tool) => JSON.stringify(tool.inputSchema) !== JSON.stringify(cla.find((t) => t.name === tool.name)?.inputSchema)).map((t) => t.name)
    add("tools.same_schemas", differing.length === 0, differing.length ? `schemas differ: ${differing.join(",")}` : "identical")
  } else add("tools.same_list", false, `a host never listed its tools (copilot ${Boolean(cop)}, claude ${Boolean(cla)})`)

  const [sc, sl] = [shared.surface.copilot, shared.surface.claude]
  if (sc && sl) {
    const missingSkills = sl.skills.filter((s) => !sc.skills.includes(s))
    add("skills.copilot_has_every_claude_skill", missingSkills.length === 0, missingSkills.length ? `missing on Copilot: ${missingSkills.join(", ")}` : `${sc.skills.length} skills on Copilot, ${sl.skills.length} on Claude`)
    const extra = sc.skills.filter((s) => !sl.skills.includes(s))
    if (extra.length) add("skills.claude_has_every_copilot_skill", false, `missing on Claude: ${extra.join(", ")}`)
    const missingAgents = sl.agents.filter((a) => !sc.agents.includes(a))
    add("agents.copilot_has_every_claude_agent", missingAgents.length === 0, missingAgents.length ? `missing on Copilot: ${missingAgents.join(", ")}` : sc.agents.join(", "))
  }

  const [hc, hl] = [shared.hooks.copilot, shared.hooks.claude]
  if (hc && hl) {
    // Each host installs the plugin in its own folder, so the plugin root and the session's temp folder are named alike first.
    const strip = (text, pluginRoot) => text.split(pluginRoot).join("<plugin>").replace(/\\/gu, "/").split(pluginRoot.replace(/\\/gu, "/")).join("<plugin>").replace(/\/[^\s"'`]*r\d+-(copilot|claude)/gu, "<root>")
    const firstLine = (hook) => strip(hook.startContext.split("\n")[0], hook.pluginRoot)
    const [a, b] = [firstLine(hc), firstLine(hl)]
    let at = 0
    while (at < a.length && a[at] === b[at]) at++
    add("hooks.same_startup_line", a === b, a === b ? a.slice(0, 160) : `differs at character ${at}: copilot "…${a.slice(Math.max(0, at - 40), at + 120)}" / claude "…${b.slice(Math.max(0, at - 40), at + 120)}"`)
    // Copilot's boot text is cut to 1.4 KB on purpose, so it may run a little shorter than Claude's; a loss of more than a fifth is still a missing section.
    add("hooks.copilot_context_not_smaller", hc.startContext.length >= hl.startContext.length * 0.8, `copilot ${hc.startContext.length} chars, claude ${hl.startContext.length} chars`)
  }
  // Every hook event a plugin registers for Claude Code should have its Copilot counterpart registered too.
  const counterpart = { SessionStart: "sessionStart", SessionEnd: "sessionEnd", Stop: "agentStop", UserPromptSubmit: "userPromptSubmitted", PreToolUse: "preToolUse", PostToolUse: "postToolUse", SubagentStart: "subagentStart", SubagentStop: "subagentStop" }
  // Copilot runs `userPromptSubmitted` for a child agent's first prompt, and Desk's hook there gives the child its line, so Desk needs no `subagentStart` hook.
  const carriedBy = { desk: { SubagentStart: "userPromptSubmitted" } }
  for (const plugin of ["desk", "superpowers", "plain-language"]) {
    const dir = path.join(shared.pluginsSource, plugin, "hooks")
    const claudeEvents = fs.existsSync(path.join(dir, "hooks.json")) ? Object.keys(readJson(path.join(dir, "hooks.json")).hooks) : []
    const copilotEvents = fs.existsSync(path.join(dir, "copilot-hooks.json")) ? Object.keys(readJson(path.join(dir, "copilot-hooks.json")).hooks) : []
    const missing = claudeEvents.filter((event) => !copilotEvents.includes(carriedBy[plugin]?.[event] ?? counterpart[event] ?? event))
    add(`hooks.${plugin}.copilot_has_every_claude_event`, missing.length === 0, missing.length ? `${plugin} registers ${missing.join(", ")} for Claude Code but no Copilot counterpart (${missing.map((e) => counterpart[e] ?? e).join(", ")})` : `Claude: ${claudeEvents.join(", ")}; Copilot: ${copilotEvents.join(", ")}`)
  }

  // Reliability and speed.
  const byHost = (host) => results.filter((r) => r.host === host)
  const fails = (host) => byHost(host).filter((r) => !r.ok && !r.known).length
  add("reliability.copilot_not_worse", fails("copilot") <= fails("claude"), `unexpected failures: copilot ${fails("copilot")}, claude ${fails("claude")}`)
  const ids = [...new Set(results.map((r) => r.id))]
  for (const id of ids) {
    const c = byHost("copilot").filter((r) => r.id === id)
    const l = byHost("claude").filter((r) => r.id === id)
    if (c.length && l.length && c.some((r) => !r.ok) && l.every((r) => r.ok)) add(`reliability.${id}`, false, "fails on Copilot, passes on Claude")
  }
  for (const name of ["desk_server_cold_start_ms", "desk_ready_ms", "desk_session_start_hook_ms", "web_server_cold_start_ms", "boot_ms", "first_meaning_recall_ms"]) {
    const cValues = metrics.filter((m) => m.host === "copilot" && m.name === name).map((m) => m.value)
    const lValues = metrics.filter((m) => m.host === "claude" && m.name === name).map((m) => m.value)
    if (cValues.length === 0 || lValues.length === 0) continue
    const [c, l] = [median(cValues), median(lValues)]
    const samples = Math.min(cValues.length, lValues.length)
    // Two samples cannot tell a gap from noise: a local run had claude at 5761 and 18908 ms on one host, and #864 had 6087 against 3278 on a passing previous commit.
    // Slower only past noise: 50% and 300 ms both.
    const slower = c > l * 1.5 && c - l > 300
    const detail = `copilot p50 ${Math.round(c)} ms, claude p50 ${Math.round(l)} ms`
    if (samples < MIN_SPEED_SAMPLES) parity.push({ id: `speed.${name}`, ok: true, informational: true, samples, detail })
    else add(`speed.${name}`, !slower, detail)
  }
}

// ---- reporting ----

function summarize(options, shared, wallMs) {
  const checks = {}
  for (const r of results) {
    const key = `${r.host} ${r.id}`
    checks[key] ??= { host: r.host, id: r.id, area: r.area, runs: 0, passed: 0, failed: 0, ms: [], known: r.known, errors: [] }
    const entry = checks[key]
    entry.runs += 1
    entry[r.ok ? "passed" : "failed"] += 1
    entry.ms.push(r.ms)
    // Compare all three checkout readings even when a later repeat fails differently.
    const checkout = ["git.commits_reach_remote", "task_update.slow_commit_finished", "git.sync_end_pushes_or_records"].includes(r.id)
    if (r.error && (checkout || entry.errors.length < 3)) entry.errors.push(r.error)
  }
  const checkRows = Object.values(checks).map((c) => ({ ...c, p50_ms: median(c.ms), p95_ms: percentile(c.ms, 95), ms: undefined }))
  const metricRows = {}
  for (const m of metrics) {
    const key = `${m.host} ${m.name}`
    metricRows[key] ??= { host: m.host, name: m.name, unit: m.unit, values: [] }
    metricRows[key].values.push(m.value)
  }
  const metricList = Object.values(metricRows).map((m) => ({ ...m, p50: median(m.values), p95: percentile(m.values, 95), max: Math.max(...m.values) }))
  const unexpected = checkRows.filter((c) => c.failed > 0 && !c.known)
  const flaky = checkRows.filter((c) => c.failed > 0 && c.passed > 0)
  for (const p of parity) if (KNOWN[`parity:${p.id}`]) p.known = KNOWN[`parity:${p.id}`]
  const parityFailures = parity.filter((p) => !p.ok && !p.known)
  return {
    schemaVersion: 1,
    label: options.label,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    desk_version: readJson(path.join(options.plugins, "desk", "plugin.json")).version,
    git_head: (() => { try { return git(repoRoot, ["rev-parse", "HEAD"]) } catch { return null } })(),
    started_at: shared.startedAt,
    wall_ms: wallMs,
    repeat: options.repeat,
    caches_seeded: shared.seeded,
    npm_registry: shared.npmRegistry ?? "default",
    load_average: os.loadavg().map((v) => Math.round(v * 10) / 10),
    cpus: os.cpus().length,
    totals: {
      runs: results.length,
      passed: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      known_failures: results.filter((r) => !r.ok && r.known).length,
      unexpected_failures: unexpected.length,
      flaky_checks: flaky.length,
      parity_gaps: parity.filter((p) => !p.ok).length,
      unexpected_parity_gaps: parity.filter((p) => !p.ok && !KNOWN[`parity:${p.id}`]).length,
    },
    ok: unexpected.length === 0 && parityFailures.length === 0,
    checks: checkRows,
    skill_intake_hooks: skillIntakeHooks,
    metrics: metricList,
    parity,
    known: KNOWN,
  }
}

function markdown(summary) {
  const fmt = (v, unit = "ms") => (v === null || v === undefined ? "–" : unit === "ms" ? `${Math.round(v)}` : `${Math.round(v * 10) / 10}`)
  const lines = [
    `# Desk black-box run: ${summary.label}`,
    "",
    `Desk ${summary.desk_version} at ${summary.git_head?.slice(0, 12) ?? "unknown"}, Node ${summary.node}, ${summary.repeat} repeat(s), ${Math.round(summary.wall_ms / 1000)} s wall. Caches seeded: ${JSON.stringify(summary.caches_seeded)}.`,
    "",
    `**${summary.ok ? "PASS" : "FAIL"}**: ${summary.totals.passed} of ${summary.totals.runs} check runs passed; ${summary.totals.unexpected_failures} unexpected failure(s), ${summary.totals.known_failures} known, ${summary.totals.flaky_checks} flaky, ${summary.totals.parity_gaps} parity gap(s) (${summary.totals.unexpected_parity_gaps} not known).`,
    "",
    "## Measurements",
    "",
    "| Measure | Copilot p50 | Copilot p95 | Claude p50 | Claude p95 | Unit |",
    "| --- | --- | --- | --- | --- | --- |",
  ]
  const names = [...new Set(summary.metrics.map((m) => m.name))]
  for (const name of names) {
    const c = summary.metrics.find((m) => m.name === name && m.host === "copilot")
    const l = summary.metrics.find((m) => m.name === name && m.host === "claude")
    const unit = (c ?? l).unit
    lines.push(`| ${name} | ${fmt(c?.p50, unit)} | ${fmt(c?.p95, unit)} | ${fmt(l?.p50, unit)} | ${fmt(l?.p95, unit)} | ${unit} |`)
  }
  lines.push("", "## Parity", "", "| Check | Result | Detail |", "| --- | --- | --- |")
  for (const p of summary.parity) {
    const result = p.informational ? `speed (informational, n=${p.samples})` : p.ok ? (p.known ? "same (was known)" : "same") : p.known ? "GAP (known)" : "GAP"
    lines.push(`| ${p.id} | ${result} | ${p.detail.replace(/\|/gu, "/")} |`)
  }
  lines.push("", "## Checks", "", "| Check | Area | Copilot | Claude | Copilot p50 ms | Claude p50 ms |", "| --- | --- | --- | --- | --- | --- |")
  const ids = [...new Set(summary.checks.map((c) => c.id))]
  for (const id of ids) {
    const c = summary.checks.find((x) => x.id === id && x.host === "copilot")
    const l = summary.checks.find((x) => x.id === id && x.host === "claude")
    const cell = (x) => (x === undefined ? "–" : `${x.passed}/${x.runs}${x.failed ? (x.known ? " known" : " FAIL") : ""}`)
    lines.push(`| ${id} | ${(c ?? l).area} | ${cell(c)} | ${cell(l)} | ${fmt(c?.p50_ms)} | ${fmt(l?.p50_ms)} |`)
  }
  const failing = summary.checks.filter((c) => c.failed > 0)
  if (failing.length) {
    lines.push("", "## Failures", "")
    for (const f of failing) {
      // Indented code keeps Git's columns and filenames literal in the Actions summary.
      const error = f.errors[0] ?? ""
      const preview = error.length > 300 ? `${error.slice(0, 300)}... (full error in JSON)` : error
      lines.push(`- ${f.host} ${f.id}${f.known ? ` (known: ${f.known})` : ""}:`, "", ...preview.split(/\r?\n/u).map(line => `      ${line}`), "")
    }
  }
  return `${lines.join("\n")}\n`
}

// ---- cleanup of processes this run started ----

function processesUnder(tempRoot) {
  try {
    const out = WINDOWS
      ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"], { encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
      : execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
    const needle = [tempRoot, tempRoot.split(path.sep).join("/")]
    return out.split(/\r?\n/u).map((line) => /^\s*(\d+)\s+(.*)$/u.exec(line)).filter(Boolean)
      .filter((m) => Number(m[1]) !== process.pid && needle.some((n) => m[2].includes(n))).map((m) => ({ pid: Number(m[1]), command: m[2] }))
  } catch {
    return []
  }
}

async function cleanup(tempRoot, keep) {
  // Detached helpers Desk started for this run's throwaway homes (factory delivery, sync, readiness) carry the temp root in their command line.
  let left = processesUnder(tempRoot)
  for (const { pid } of left) { try { process.kill(pid, "SIGTERM") } catch { /* gone */ } }
  if (left.length) await sleep(1500)
  for (const { pid } of processesUnder(tempRoot)) { try { process.kill(pid, "SIGKILL") } catch { /* gone */ } }
  left = processesUnder(tempRoot)
  if (!keep) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        removeTreeSync(tempRoot)
        break
      } catch {
        await sleep(1000)
      }
    }
  }
  return left
}

async function warmUp(options, tempRoot) {
  const root = path.join(tempRoot, "warm-up")
  fs.mkdirSync(root, { recursive: true })
  const home = makeHome(root)
  const env = personEnv(home)
  const { desk } = makeDesk({ root, env })
  const session = new McpSession({ command: process.execPath, args: [path.join(options.plugins, "desk", "mcp", "bootstrap.cjs")], cwd: desk, env: { ...env, DESK: desk }, name: "warm-up" })
  try {
    await session.handshake("warm-up")
    await session.call("desk_status", {})
  } catch (error) {
    console.log(`warm-up start failed (not a check): ${error.message.slice(0, 200)}`)
  } finally {
    await session.close()
  }
}

// ---- main ----

async function main() {
  const options = parseArgs(process.argv.slice(2))
  progress("setup")
  const tempRoot = makeTempRoot()
  const shared = { tempRoot, pluginsSource: options.plugins, tools: {}, surface: {}, hooks: {}, unpushed: {}, seeded: {}, startedAt: new Date().toISOString() }
  if (nativeReceiptTraceRequested(process.env)) shared.nativeReceiptTrace = new NativeReceiptCollector({ retainPassed: nativeStageTraceRequested(process.env) })
  try {
    const registry = execFileSync(WINDOWS ? "npm.cmd" : "npm", ["config", "get", "registry"], { encoding: "utf8", shell: WINDOWS, windowsHide: true, timeout: 20000 }).trim()
    if (/^https?:\/\//u.test(registry) && !/registry\.npmjs\.org/u.test(registry)) shared.npmRegistry = registry
  } catch { /* npm's default registry */ }
  const started = performance.now()
  console.log(`Desk black-box tester: ${options.hosts.join(" and ")}, ${options.repeat} repeat(s), temp ${tempRoot}`)
  let leftover = []
  try {
    // One untimed start first, so the first host measured does not alone pay for a cold machine (Node, Git and the disk cache).
    progress("warm_up")
    await warmUp(options, tempRoot)
    for (let repeat = 1; repeat <= options.repeat; repeat++) {
      // Alternate the order so neither host always runs first on a cold machine.
      const order = repeat % 2 === 1 ? options.hosts : [...options.hosts].reverse()
      for (const host of order) {
        const before = results.length
        await hostSession(options, host, repeat, shared)
        shared.seeded[`${host}#${repeat}`] = shared.lastSeeded
        const run = results.slice(before)
        console.log(`[${host} #${repeat}] ${run.filter((r) => r.ok).length}/${run.length} checks passed`)
      }
    }
  } finally {
    progress("cleanup")
    leftover = await cleanup(tempRoot, options.keep)
  }
  progress("report")
  parityChecks(shared, options.hosts)
  const summary = summarize(options, shared, performance.now() - started)
  if (shared.nativeReceiptTrace) {
    summary.native_receipt_trace = shared.nativeReceiptTrace.snapshot()
    const hashes = {}
    for (const file of NATIVE_RECEIPT_SOURCE_FILES) {
      try { hashes[file] = createHash("sha256").update(fs.readFileSync(path.join(repoRoot, file))).digest("hex") }
      catch { hashes[file] = null }
    }
    let dirty = null
    try { dirty = git(repoRoot, ["status", "--porcelain", "--untracked-files=normal"]) !== "" } catch { /* Unknown is not clean. */ }
    const head = summary.git_head
    summary.native_receipt_source = { head: typeof head === "string" && (head.length === 40 || head.length === 64) &&
      /^[a-f0-9]+$/u.test(head) ? head : null, dirty, hashes }
  }
  summary.leftover_processes = leftover.map((p) => p.command.slice(0, 200))
  if (leftover.length) summary.ok = false
  fs.mkdirSync(options.out, { recursive: true })
  const base = path.join(options.out, `blackbox-${options.label}`)
  fs.writeFileSync(`${base}.json`, nativeReceiptArtifactJson(summary, Boolean(shared.nativeReceiptTrace)))
  fs.writeFileSync(`${base}.md`, markdown(summary))
  console.log(markdown(summary))
  console.log(`Wrote ${base}.json and ${base}.md`)
  if (leftover.length) console.log(`Processes still running after cleanup: ${leftover.map((p) => p.pid).join(", ")}`)
  process.exitCode = summary.ok ? 0 : 1
  progress("results_written")
}

await main()
