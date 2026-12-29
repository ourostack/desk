// The automatic refresh of a stale Desk: the host's own command, detached, claimed once an hour, never waited for by boot.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, promises as fs, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { waitForNoProcessesUnder, processesWithCwdUnder, reapProcessesUnder } from "../_process_hygiene.js"
import { runBootCli } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { checkStaleDesk, latestPluginUrl, staleDeskFinding } from "../../../../../plugins/desk/mcp/src/runtime/stale-desk.js"
import {
  REFRESH_STAMP_FILE,
  REFRESH_TTL_MS,
  claudeMarketplace,
  copilotInstalled,
  planStaleRefresh,
  refreshPlan,
  startStaleRefresh,
  startedLine,
} from "../../../../../plugins/desk/mcp/src/runtime/stale-desk-refresh.js"
import { deriveAgencySpec, isAgencySession } from "../../../../../plugins/desk/mcp/src/runtime/desk-channel.js"

const SPEC = "copilot:github:ourostack/desk:plugins/desk@main"
const CLAUDE_SPEC = "claude:github:ourostack/desk:plugins/desk@main"
const CLAUDE_ROOT = "/h/.claude/plugins/cache/ourostack/desk/3.2.0-alpha.153"
const posix = process.platform !== "win32"

// An Agency data directory as the real one is laid out: a cache index, cached copies, and a per-session plugin copy.
async function agency({ version = "3.2.0-alpha.153", index } = {}) {
  const home = await mkTempRoot("desk-refresh-home-")
  const plugins = path.join(home, ".local", "agency", "plugins")
  const cache = path.join(plugins, "cache")
  const entries = index ?? {
    [SPEC]: { dir_name: "aaa" },
    [CLAUDE_SPEC]: { dir_name: "ccc" },
    "copilot:github:ourostack/desk:plugins/crew@main": { dir_name: "bbb" },
    "copilot:github:ourostack/ouroboros-skills:plugins/desk@v2-alpha": { dir_name: "ddd" },
    "copilot:github:someone/desk:plugins/desk@main": { dir_name: "ddd" },
    "copilot:github:ourostack/desk:plugins/desk@v2": { dir_name: "ddd" },
  }
  for (const [dir, v] of [["aaa", version], ["ccc", version], ["ddd", version]]) {
    await fs.mkdir(path.join(cache, "entries", dir), { recursive: true })
    await fs.writeFile(path.join(cache, "entries", dir, "plugin.json"), JSON.stringify({ name: "desk", version: v }))
  }
  await fs.writeFile(path.join(cache, "cache_index.json"), JSON.stringify({ entries }))
  const pluginRoot = path.join(plugins, "sessions", "agency-plugin-abc.p1", "desk")
  await fs.mkdir(pluginRoot, { recursive: true })
  return { home, pluginRoot }
}

const finding = (agentHost = "claude") => staleDeskFinding({ running: "3.2.0-alpha.153", latest: "3.2.0-alpha.172", agentHost })

test("Agency is detected from its environment and from the session copy path", async () => {
  const { pluginRoot } = await agency()
  assert.equal(isAgencySession({ env: { AGENCY_ENGINE: "copilot" }, pluginRoot: "/x/desk" }), true)
  assert.equal(isAgencySession({ env: { AGENCY_SESSION_ID: "id" }, pluginRoot: "/x/desk" }), true)
  assert.equal(isAgencySession({ env: {}, pluginRoot }), true)
  assert.equal(isAgencySession({ env: { COPILOT_CLI: "1" }, pluginRoot: "/Users/a/.copilot/installed-plugins/desk" }), false)
  assert.equal(isAgencySession({ env: {}, pluginRoot: "/x/plugins/sessions" }), false)
})

test("the Agency spec is the pinned ourostack/desk plugin on main for the session's engine, from the cache index, at the running version", async () => {
  const { home, pluginRoot } = await agency()
  const derive = (extra = {}) => deriveAgencySpec({ env: { AGENCY_ENGINE: "copilot" }, agentHost: "copilot", pluginRoot, running: "3.2.0-alpha.153", homeDir: home, ...extra })
  assert.equal(derive(), SPEC)
  assert.equal(derive({ running: "9.9.9" }), null)
  assert.equal(derive({ readFile: () => { throw new Error("nope") } }), null)
  // Claude under Agency has no AGENCY_ENGINE here: the engine comes from the agent host, not a copilot default.
  assert.equal(derive({ env: {}, agentHost: "claude" }), CLAUDE_SPEC)
  assert.equal(derive({ env: {}, agentHost: "copilot" }), SPEC)
  assert.equal(derive({ env: {}, agentHost: "unknown" }), null)
  assert.equal(derive({ env: { AGENCY_ENGINE: "claude" }, agentHost: "copilot" }), CLAUDE_SPEC)
  // Other orgs, other refs and other plugins in the index are never touched.
  for (const key of ["copilot:github:someone/desk:plugins/desk@main", "copilot:github:ourostack/desk:plugins/desk@v2", "copilot:github:ourostack/ouroboros-skills:plugins/desk@v2-alpha"]) {
    const odd = await agency({ index: { [key]: { dir_name: "ddd" } } })
    assert.equal(deriveAgencySpec({ env: {}, agentHost: "copilot", pluginRoot: odd.pluginRoot, running: "3.2.0-alpha.153", homeDir: odd.home }), null, key)
  }
  // The release channel is preferred; a session from before it still finds its @main copy.
  const RELEASE_SPEC = "copilot:github:ourostack/desk:plugins/desk@release"
  const both = await agency({ index: { [RELEASE_SPEC]: { dir_name: "aaa" }, [SPEC]: { dir_name: "ddd" } } })
  assert.equal(deriveAgencySpec({ env: {}, agentHost: "copilot", pluginRoot: both.pluginRoot, running: "3.2.0-alpha.153", homeDir: both.home }), RELEASE_SPEC)
  const releaseOther = await agency({ index: { [RELEASE_SPEC]: { dir_name: "missing" }, [SPEC]: { dir_name: "aaa" } } })
  assert.equal(deriveAgencySpec({ env: {}, agentHost: "copilot", pluginRoot: releaseOther.pluginRoot, running: "3.2.0-alpha.153", homeDir: releaseOther.home }), null, "an unreadable release copy is an error, not a reason to guess")
  const none = await agency({ index: {} })
  assert.equal(deriveAgencySpec({ env: {}, agentHost: "copilot", pluginRoot: none.pluginRoot, running: "3.2.0-alpha.153", homeDir: none.home }), null)
  await fs.writeFile(path.join(none.home, ".local", "agency", "plugins", "cache", "cache_index.json"), JSON.stringify({}))
  assert.equal(deriveAgencySpec({ env: {}, agentHost: "copilot", pluginRoot: none.pluginRoot, running: "3.2.0-alpha.153", homeDir: none.home }), null)
  const nullEntry = await agency({ index: { [SPEC]: null } })
  assert.equal(deriveAgencySpec({ env: {}, agentHost: "copilot", pluginRoot: nullEntry.pluginRoot, running: "3.2.0-alpha.153", homeDir: nullEntry.home }), null)
  // A path that only looks like a session copy falls back to the home directory's Agency data.
  assert.equal(deriveAgencySpec({ env: {}, agentHost: "copilot", pluginRoot: "/x/plugins/sessions", running: "3.2.0-alpha.153", homeDir: home }), SPEC)
  // An unreadable or blank running version never matches a versionless or null-version @main cache entry.
  const versionless = await agency({ index: { [SPEC]: { dir_name: "aaa" } } })
  for (const manifest of [{}, { version: null }, { version: "" }]) {
    await fs.writeFile(path.join(versionless.home, ".local", "agency", "plugins", "cache", "entries", "aaa", "plugin.json"), JSON.stringify(manifest))
    for (const running of [null, undefined, ""]) {
      assert.equal(deriveAgencySpec({ env: {}, agentHost: "copilot", pluginRoot: versionless.pluginRoot, running, homeDir: versionless.home }), null)
    }
  }
})

test("the plan per host; Copilot only for an installed plugin, never a dev checkout or --plugin-dir", async () => {
  const { home, pluginRoot } = await agency()
  const base = { running: "3.2.0-alpha.153", homeDir: home }
  // Agency refreshes its own cached Desk; removing that copy is what left sessions with no Desk under a GitHub rate limit.
  assert.equal(refreshPlan({ ...base, env: { AGENCY_ENGINE: "copilot" }, pluginRoot, agentHost: "copilot" }), null)
  assert.equal(refreshPlan({ ...base, env: {}, pluginRoot, agentHost: "claude" }), null)
  const installed = path.join(home, ".copilot", "installed-plugins", "ourostack", "desk")
  const direct = refreshPlan({ ...base, env: {}, pluginRoot: installed, agentHost: "copilot" })
  assert.deepEqual([direct.command, direct.args], ["copilot", ["plugin", "update", "desk"]])
  assert.equal(refreshPlan({ ...base, env: {}, pluginRoot: "/Users/me/code/desk/plugins/desk", agentHost: "copilot" }), null)
  assert.equal(refreshPlan({ ...base, env: {}, pluginRoot: path.join(home, ".copilot", "installed-plugins"), agentHost: "copilot" }), null)
  assert.equal(refreshPlan({ ...base, env: {}, pluginRoot: path.join(home, ".copilot", "other", "desk"), agentHost: "copilot" }), null)
  assert.equal(copilotInstalled({ env: { COPILOT_HOME: "/c" }, pluginRoot: "/c/installed-plugins/m/desk", homeDir: home }), true)
  assert.equal(copilotInstalled({ env: { COPILOT_HOME: "/c" }, pluginRoot: installed, homeDir: home }), false)
  const claude = refreshPlan({ ...base, env: {}, pluginRoot: CLAUDE_ROOT, agentHost: "claude" })
  assert.deepEqual([claude.command, claude.args, claude.doing], ["claude", ["plugin", "update", "desk@ourostack"], "running claude plugin update desk@ourostack"])
  assert.equal(refreshPlan({ ...base, env: {}, pluginRoot: "/some/checkout/plugins/desk", agentHost: "claude" }), null)
  assert.equal(refreshPlan({ ...base, env: {}, pluginRoot: "/x", agentHost: "unknown" }), null)
  assert.equal(claudeMarketplace({ pluginRoot: "/h/.claude/plugins/cache/odd name/desk/1.0.0" }), null)
  assert.equal(claudeMarketplace({ pluginRoot: "/h/.claude/plugins/cache/ourostack/desk/1.0.0/extra" }), null)
})

test("the started line says what was started and the new version", () => {
  const plan = refreshPlan({ env: {}, pluginRoot: CLAUDE_ROOT, agentHost: "claude", running: "x", homeDir: "/h" })
  assert.equal(startedLine(finding(), plan), "Desk 3.2.0-alpha.153 is 19 releases behind main (3.2.0-alpha.172); running claude plugin update desk@ourostack in the background, so a new session will run 3.2.0-alpha.172.")
  assert.equal(startedLine({ ...finding(), behind: null }, plan), "Desk 3.2.0-alpha.153 is behind main (3.2.0-alpha.172); running claude plugin update desk@ourostack in the background, so a new session will run 3.2.0-alpha.172.")
})

async function ctx(over = {}) {
  const stateDir = await mkTempRoot("desk-refresh-state-")
  return { stateDir, options: { finding: finding(), env: {}, pluginRoot: CLAUDE_ROOT, agentHost: "claude", stateDir, root: "/desk", allowInTest: true, ...over } }
}

test("planning: the switch and the node:test default disable it; a recent stamp skips or reports the failed attempt; otherwise it is ready", async () => {
  const { options, stateDir } = await ctx()
  assert.equal(planStaleRefresh({ ...options, env: { DESK_BOOT_AUTO_REFRESH: "0" } }).state, "disabled")
  assert.equal(planStaleRefresh({ ...options, allowInTest: undefined }).state, "disabled")
  assert.equal(planStaleRefresh(options).state, "ready")
  assert.equal(planStaleRefresh({ ...options, pluginRoot: undefined }).state, "unavailable")
  assert.equal(planStaleRefresh({ ...options, pluginRoot: "/some/checkout" }).state, "unavailable")
  const stamp = path.join(stateDir, REFRESH_STAMP_FILE)
  const at = Date.parse("2026-10-01T00:00:00Z")
  for (const [ok, expected] of [[null, "skipped"], [true, "skipped"], [false, "failed"]]) {
    await fs.writeFile(stamp, JSON.stringify({ attempted_at: new Date(at).toISOString(), ok }))
    assert.equal(planStaleRefresh({ ...options, now: () => at + REFRESH_TTL_MS - 1000 }).state, expected)
    assert.equal(planStaleRefresh({ ...options, now: () => at + REFRESH_TTL_MS + 1000 }).state, "ready")
  }
  await fs.writeFile(stamp, JSON.stringify({ attempted_at: "2999-01-01T00:00:00Z" }))
  assert.equal(planStaleRefresh(options).state, "ready")
  await fs.writeFile(stamp, JSON.stringify({ attempted_at: "yesterday-ish" }))
  assert.equal(planStaleRefresh(options).state, "ready")
  const xdg = await mkTempRoot("desk-refresh-xdg-")
  assert.equal(planStaleRefresh({ ...options, stateDir: undefined, env: { XDG_STATE_HOME: xdg } }).state, "ready")
})

const fakeSpawn = (calls) => (command, args, opts) => { calls.push({ command, args, opts }); return { unref() { calls.at(-1).unref = true } } }

test("starting stamps the attempt before it spawns, detached and unref'd; a second planner starts nothing until the stamp is an hour old", async () => {
  const { options, stateDir } = await ctx()
  const calls = []
  const first = planStaleRefresh(options)
  const second = planStaleRefresh(options)
  assert.equal(first.state, "ready")
  assert.equal(second.state, "ready")
  const spawnFn = (...args) => {
    assert.equal(JSON.parse(readFileSync(path.join(stateDir, REFRESH_STAMP_FILE), "utf8")).ok, null)
    return fakeSpawn(calls)(...args)
  }
  assert.equal(startStaleRefresh({ ...options, prepared: first, spawn: spawnFn }).state, "started")
  assert.equal(startStaleRefresh({ ...options, prepared: second, spawn: spawnFn }).state, "started_elsewhere")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].opts.detached, true)
  assert.equal(calls[0].opts.stdio, "ignore")
  assert.equal(calls[0].unref, true)
  const config = JSON.parse(calls[0].args[2])
  assert.equal(config.shown, "claude plugin update desk@ourostack")
  assert.equal(config.timeoutMs, 300_000)
  assert.ok(config.timeoutMs < REFRESH_TTL_MS, "a hung update must stop before the next attempt")
  assert.equal(startStaleRefresh({ ...options, prepared: second, spawn: spawnFn, now: () => Date.now() + REFRESH_TTL_MS }).state, "started")
})

test("a direct Copilot install keeps its own command, with the same five minutes as Claude Code", async () => {
  const { options } = await ctx({ agentHost: "copilot", finding: finding("copilot"), homeDir: "/h", pluginRoot: "/h/.copilot/installed-plugins/desk" })
  const calls = []
  const prepared = planStaleRefresh(options)
  assert.equal(startStaleRefresh({ ...options, prepared, spawn: fakeSpawn(calls) }).state, "started")
  const config = JSON.parse(calls[0].args[2])
  assert.deepEqual([config.shown, config.timeoutMs], ["copilot plugin update desk", 300_000])
})

test("a spawn that throws, or a state directory that cannot be made, is a failed start, logged, never a throw", async () => {
  const { options, stateDir } = await ctx()
  const prepared = planStaleRefresh(options)
  assert.equal(startStaleRefresh({ ...options, prepared, spawn: () => { throw new Error("denied") } }).state, "failed")
  assert.match(readFileSync(path.join(stateDir, "repairs.log"), "utf8"), /stale Desk refresh could not start \(claude\): denied/u)
  await fs.rm(path.join(stateDir, REFRESH_STAMP_FILE))
  assert.equal(startStaleRefresh({ ...options, prepared, root: undefined, spawn: fakeSpawn([]) }).state, "started")
  assert.equal(JSON.parse(readFileSync(path.join(stateDir, REFRESH_STAMP_FILE), "utf8")).ok, null)
  const file = path.join(await mkTempRoot("desk-refresh-file-"), "not-a-dir")
  writeFileSync(file, "x")
  assert.equal(startStaleRefresh({ ...options, stateDir: file, prepared: { ...prepared, dir: file }, root: undefined }).state, "failed")
})

const out = () => { const chunks = []; return { chunks, stdout: { write: (c) => chunks.push(c) } } }
const stale = (agentHost) => async () => ({ boot_complete: true, status: "ok", degraded: [], pending: [], instructions: [], root: { path: "/desk" }, host: { agent: agentHost }, stale_desk: finding(agentHost) })

test("a migrated Claude cache refreshes from release when main's older version would suppress it", async () => {
  const { stateDir } = await ctx()
  const plugins = path.join(await mkTempRoot("claude-marketplace-"), "plugins")
  const pluginRoot = path.join(plugins, "cache/ourostack/desk/3.2.1527")
  const catalog = path.join(plugins, "marketplaces/ourostack/.claude-plugin/marketplace.json")
  await fs.mkdir(pluginRoot, { recursive: true })
  await fs.mkdir(path.dirname(catalog), { recursive: true })
  writeFileSync(path.join(pluginRoot, "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.1527" }))
  const urls = []
  const check = () => checkStaleDesk({
    env: {}, agentHost: "claude", pluginRoot, stateDir, fetchFn: async (url) => {
      urls.push(url)
      return { ok: true, text: async () => JSON.stringify({ version: url === latestPluginUrl("release") ? "3.2.1529" : "3.2.1524" }) }
    },
  })
  const list = (source) => writeFileSync(catalog, JSON.stringify({ plugins: [{ name: "desk", source }] }))
  const source = { source: "git-subdir", url: "ourostack/desk", path: "plugins/desk", ref: "release" }
  assert.equal(await check(), null, "a missing marketplace is not evidence for release")
  for (const other of ["./plugins/desk", { ...source, ref: "main" }, { ...source, url: "other/desk" }, { ...source, url: "https://github.com/other/desk.git" }, { ...source, url: "https://example.invalid/ourostack/desk.git" }, { ...source, path: "plugins/other" }, { ...source, sha: "a".repeat(40) }]) {
    list(other)
    assert.equal(await check(), null)
  }
  list(source)
  const finding = await check()
  assert.deepEqual(urls, [latestPluginUrl("main"), latestPluginUrl("release")])
  assert.equal(finding.latest, "3.2.1529")
  list({ ...source, url: "https://github.com/ourostack/desk.git" })
  assert.equal((await check()).latest, "3.2.1529", "the HTTPS address is the same release listing")
  const calls = []
  const io = out()
  const bootFn = async () => ({ ...await stale("claude")(), stale_desk: finding })
  await runBootCli({ argv: ["--json"], env: {}, io, bootFn, refreshOptions: { stateDir, pluginRoot, allowInTest: true, spawn: fakeSpawn(calls) } })
  const result = JSON.parse(io.chunks[0]).stale_desk
  assert.equal(result.auto_refresh, "started")
  assert.match(result.line, /behind the release channel \(3\.2\.1529\); running claude plugin update desk@ourostack/u)
  assert.equal(calls.length, 1)
})

test("boot writes its text, with the started line near the top, before the refresh starts", async () => {
  const { stateDir } = await ctx()
  const calls = []
  const io = out()
  let written
  const spawnFn = (...args) => { written = io.chunks.length; return fakeSpawn(calls)(...args) }
  await runBootCli({ argv: [], env: {}, io, bootFn: stale("claude"), refreshOptions: { stateDir, allowInTest: true, pluginRoot: CLAUDE_ROOT, spawn: spawnFn } })
  assert.equal(written, 1, "the output was already written when the refresh started")
  assert.equal(io.chunks.length, 1)
  const lines = io.chunks[0].split("\n")
  assert.match(lines[0], /^Desk boot: ok \| desk \/desk \| host unknown \/ unknown \/ claude$/u)
  assert.equal(lines[1], "Desk 3.2.0-alpha.153 is 19 releases behind main (3.2.0-alpha.172); running claude plugin update desk@ourostack in the background, so a new session will run 3.2.0-alpha.172.")
  assert.equal(calls.length, 1)
})

test("--json is written before the refresh starts and says it started", async () => {
  const { stateDir } = await ctx()
  const io = out()
  let written
  const spawnFn = (...args) => { written = io.chunks.length; return fakeSpawn([])(...args) }
  await runBootCli({ argv: ["--json"], env: {}, io, bootFn: stale("claude"), refreshOptions: { stateDir, allowInTest: true, pluginRoot: CLAUDE_ROOT, spawn: spawnFn } })
  assert.equal(written, 1)
  const json = JSON.parse(io.chunks[0])
  assert.equal(json.stale_desk.auto_refresh, "started")
  assert.match(json.stale_desk.line, /in the background, so a new session will run 3\.2\.0-alpha\.172\.$/u)
  assert.equal(json.stale_desk.behind, 19)
})

test("a recorded failure shows in the next boot as the manual step; an attempt within the hour is skipped; nothing runs", async () => {
  const { stateDir } = await ctx()
  const calls = []
  const refreshOptions = { stateDir, allowInTest: true, pluginRoot: CLAUDE_ROOT, spawn: fakeSpawn(calls) }
  await fs.writeFile(path.join(stateDir, REFRESH_STAMP_FILE), JSON.stringify({ attempted_at: new Date().toISOString(), ok: false, reason: "nonzero_exit" }))
  const io = out()
  await runBootCli({ argv: ["--json"], env: {}, io, bootFn: stale("claude"), refreshOptions })
  const json = JSON.parse(io.chunks[0])
  assert.equal(json.stale_desk.auto_refresh, "failed")
  assert.equal(json.stale_desk.line, "Desk 3.2.0-alpha.153 is 19 releases behind main (3.2.0-alpha.172); update it with /plugin, then start a new session.")
  await fs.writeFile(path.join(stateDir, REFRESH_STAMP_FILE), JSON.stringify({ attempted_at: new Date().toISOString(), ok: true }))
  const again = out()
  await runBootCli({ argv: [], env: {}, io: again, bootFn: stale("claude"), refreshOptions })
  assert.match(again.chunks[0], /^Desk boot: ok \| desk \/desk \| host unknown \/ unknown \/ claude\nDesk 3\.2\.0-alpha\.153 is 19 releases behind main \(3\.2\.0-alpha\.172\); update it with \/plugin/u)
  assert.equal(calls.length, 0)
})

test("a session opened while another session's update runs is told to leave it, until the limit has passed", async () => {
  const { stateDir, options } = await ctx()
  const stamp = path.join(stateDir, REFRESH_STAMP_FILE)
  const at = Date.now()
  await fs.writeFile(stamp, JSON.stringify({ attempted_at: new Date(at).toISOString(), host: "claude", ok: null }))
  const calls = []
  const io = out()
  await runBootCli({ argv: ["--json"], env: {}, io, bootFn: stale("claude"), refreshOptions: { stateDir, allowInTest: true, pluginRoot: CLAUDE_ROOT, spawn: fakeSpawn(calls), now: () => at + 299_000 } })
  const { auto_refresh, line } = JSON.parse(io.chunks[0]).stale_desk
  assert.equal(auto_refresh, "running")
  assert.equal(line, `Desk 3.2.0-alpha.153 is 19 releases behind main (3.2.0-alpha.172); an update that another session started may still be running, until ${new Date(at + 300_000).toISOString().slice(11, 19)} UTC at the latest. Leave it to finish, then start a new session. If that session is behind too, update it with /plugin, then start a new session.`)
  assert.equal(calls.length, 0)
  assert.equal(planStaleRefresh({ ...options, now: () => at + 300_000 }).state, "skipped", "a runner that died is not waited for")
  assert.equal(planStaleRefresh({ ...options, agentHost: "copilot", now: () => at }).state, "skipped", "another host's update does not update this one")
})

test("current Desk, a Copilot dev checkout and an underivable host start nothing", async () => {
  const { stateDir } = await ctx()
  const calls = []
  const refreshOptions = { stateDir, allowInTest: true, spawn: fakeSpawn(calls) }
  const io = out()
  await runBootCli({ argv: [], env: {}, io, bootFn: async () => ({ boot_complete: true, status: "ok", degraded: [], pending: [], instructions: [], stale_desk: null }), refreshOptions })
  const dev = out()
  await runBootCli({ argv: ["--json"], env: {}, io: dev, bootFn: stale("copilot"), refreshOptions: { ...refreshOptions, pluginRoot: "/Users/me/code/desk/plugins/desk" } })
  const json = JSON.parse(dev.chunks[0])
  assert.equal(json.stale_desk.auto_refresh, "unavailable")
  assert.match(json.stale_desk.line, /run copilot plugin update desk, then start a new session/u)
  assert.equal(calls.length, 0)
  assert.equal(existsSync(path.join(stateDir, REFRESH_STAMP_FILE)), false)
})

// Removing Desk's Agency cache entry left Agency nothing to serve when GitHub refused the next fetch (a rate-limit 403 after a
// reboot), so Desk alone was skipped while every other plugin loaded from its stale copy. Agency's own background refresh
// already updates Desk at each session start, so boot starts nothing and never names the removal as a step.
test("Agency: boot keeps Desk's Agency cache entry, starts nothing and never tells anyone to remove it", async () => {
  const { home, pluginRoot } = await agency()
  const { stateDir } = await ctx()
  const calls = []
  const io = out()
  await runBootCli({ argv: ["--json"], env: { AGENCY_ENGINE: "copilot", AGENCY_SESSION_ID: "x" }, io, bootFn: stale("copilot"), refreshOptions: { stateDir, homeDir: home, pluginRoot, allowInTest: true, spawn: fakeSpawn(calls) } })
  assert.equal(calls.length, 0)
  assert.equal(existsSync(path.join(stateDir, REFRESH_STAMP_FILE)), false)
  const json = JSON.parse(io.chunks[0])
  assert.equal(json.stale_desk.auto_refresh, "unavailable")
  assert.doesNotMatch(json.stale_desk.line, /cache remove|cache clean/u)
})

// ---- Real processes -------------------------------------------------------------------------------------------------------

const HARNESS = (url) => `
import { planStaleRefresh, startStaleRefresh } from ${JSON.stringify(url)}
const finding = { running: "3.2.0-alpha.153", latest: "3.2.0-alpha.172", behind: 19 }
const base = { finding, env: process.env, pluginRoot: ${JSON.stringify(CLAUDE_ROOT)}, agentHost: "claude", stateDir: process.argv[2], allowInTest: true, root: "/desk" }
const prepared = planStaleRefresh(base)
process.stdout.write("plan:" + prepared.state + "\\n")
if (prepared.state === "ready") process.stdout.write("start:" + startStaleRefresh({ ...base, prepared, timeoutMs: Number(process.argv[3]) }).state + "\\n")
`

// A fake `claude` on PATH. "hang" leaves a grandchild sleeping in the background, as an npm or launcher shim can; "count" records each run.
async function shimmed(kind) {
  const dir = await mkTempRoot("desk-refresh-shim-")
  const log = path.join(dir, "ran.log")
  const body = kind === "hang" ? "sleep 600 &\nwait\n" : `echo run >> "${log}"\n`
  await fs.writeFile(path.join(dir, "claude"), `#!/bin/sh\n${body}`, { mode: 0o755 })
  const stateDir = await mkTempRoot("desk-refresh-real-state-")
  const harness = path.join(dir, "harness.mjs")
  await fs.writeFile(harness, HARNESS(new URL("../../../../../plugins/desk/mcp/src/runtime/stale-desk-refresh.js", import.meta.url).href))
  return { dir, log, stateDir, harness, env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` } }
}

function runHarness({ harness, stateDir, env }, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(process.execPath, [harness, stateDir, String(timeoutMs)], { env, stdio: ["ignore", "pipe", "inherit"] })
    let stdout = ""
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.on("exit", () => resolve({ stdout, elapsed: Date.now() - started }))
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(check, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) { if (check()) return true; await sleep(50) }
  return check()
}

async function waitForRefreshLog(stateDir, ok, ms) {
  const stamp = path.join(stateDir, REFRESH_STAMP_FILE)
  const log = path.join(stateDir, "repairs.log")
  let record = ""
  assert.equal(await until(() => {
    if (!existsSync(stamp) || JSON.parse(readFileSync(stamp, "utf8")).ok === null || !existsSync(log)) return false
    record = readFileSync(log, "utf8")
    return record.endsWith("\n")
  }, ms), true, "expected a terminal refresh stamp and a complete repairs.log record")
  assert.equal(JSON.parse(readFileSync(stamp, "utf8")).ok, ok, record)
  return record
}

test("the next Claude session sees the new Desk even when the background update takes over eight seconds", { skip: !posix }, async (t) => {
  const { stateDir } = await ctx()
  t.after(() => reapProcessesUnder(stateDir))
  const home = await mkTempRoot("desk-refresh-slow-")
  const { running, latest } = finding()
  const cache = path.join(home, "plugins/cache/ourostack/desk")
  const pluginRoot = path.join(cache, running)
  const updated = path.join(cache, latest)
  const release = JSON.stringify({ name: "desk", version: latest })
  await fs.mkdir(pluginRoot, { recursive: true })
  await fs.writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify({ name: "desk", version: running }))
  await fs.writeFile(path.join(home, "release.json"), release)
  await fs.writeFile(path.join(home, "claude"), `#!/bin/sh
set -e
[ "$*" = "plugin update desk@ourostack" ]
/bin/sleep 9
/bin/mkdir "$UPDATED"
/bin/cp "$HOME/release.json" "$UPDATED/plugin.json"
`, { mode: 0o755 })
  const env = { HOME: home, PATH: home, UPDATED: updated }
  const check = (pluginRoot) => checkStaleDesk({ env, pluginRoot, stateDir, agentHost: "claude", fetchFn: async () => ({ ok: true, text: async () => release }) })
  const bootFn = async () => ({ ...await stale("claude")(), stale_desk: await check(pluginRoot) })
  const io = out()
  await runBootCli({ argv: ["--json"], env, io, bootFn, refreshOptions: { stateDir, pluginRoot, allowInTest: true } })
  assert.equal(JSON.parse(io.chunks[0]).stale_desk.auto_refresh, "started")
  assert.equal(existsSync(updated), false, "boot returned before installation")
  await waitForRefreshLog(stateDir, true, 20_000)
  assert.equal(readFileSync(path.join(updated, "plugin.json"), "utf8"), release)
  assert.equal(await check(updated), null, "the next session should no longer warn about an old version")
})

test("boot exits without waiting for a hung refresh; the runner kills the whole group at its own deadline and leaves no orphan", { skip: !posix }, async (t) => {
  const f = await shimmed("hang")
  t.after(() => reapProcessesUnder(f.stateDir))
  // The deadline is long next to anything a loaded or instrumented runner can spend starting processes, so the checks below happen well inside it. Boot not waiting is proven by order, not by a stopwatch: the boot process has already exited while the refresh it started is still running with no outcome recorded.
  const { stdout } = await runHarness(f, 8000)
  assert.equal(stdout, "plan:ready\nstart:started\n")
  // The runner, the shim and its sleeping grandchild all run in the state directory while the refresh hangs.
  assert.equal(await until(() => processesWithCwdUnder(f.stateDir).length >= 3, 6000), true, JSON.stringify(processesWithCwdUnder(f.stateDir)))
  assert.equal(JSON.parse(readFileSync(path.join(f.stateDir, REFRESH_STAMP_FILE), "utf8")).ok, null, "the boot process exited before the refresh finished")
  // At the deadline the group is killed, the outcome recorded, with nothing left running.
  const left = await waitForNoProcessesUnder(f.stateDir, 30000)
  assert.deepEqual(left, [], "orphaned processes after the deadline")
  const stamp = JSON.parse(readFileSync(path.join(f.stateDir, REFRESH_STAMP_FILE), "utf8"))
  assert.deepEqual([stamp.ok, stamp.reason, stamp.host], [false, "timeout", "claude"])
  assert.match(readFileSync(path.join(f.stateDir, "repairs.log"), "utf8"), /^\S+ \/desk stale Desk refresh failed \(claude: claude plugin update desk@ourostack\): timeout; Desk 3\.2\.0-alpha\.153 tried for 3\.2\.0-alpha\.172; took \d+\.\ds$/mu)
})

test("a refresh that succeeds is recorded as such, and a missing command as not_installed", { skip: !posix }, async (t) => {
  const f = await shimmed("count")
  t.after(() => reapProcessesUnder(f.stateDir))
  await runHarness(f, 4000)
  const record = await waitForRefreshLog(f.stateDir, true)
  assert.equal(readFileSync(f.log, "utf8"), "run\n")
  assert.match(record, /stale Desk refresh ran \(claude: claude plugin update desk@ourostack\); 3\.2\.0-alpha\.153 -> 3\.2\.0-alpha\.172; took \d+\.\ds\n/u)
  const missing = await shimmed("count")
  t.after(() => reapProcessesUnder(missing.stateDir))
  await fs.rm(path.join(missing.dir, "claude"))
  await runHarness({ ...missing, env: { ...process.env, PATH: missing.dir } }, 4000)
  assert.equal(await until(() => existsSync(path.join(missing.stateDir, REFRESH_STAMP_FILE)) && JSON.parse(readFileSync(path.join(missing.stateDir, REFRESH_STAMP_FILE), "utf8")).ok === false), true)
  assert.equal(JSON.parse(readFileSync(path.join(missing.stateDir, REFRESH_STAMP_FILE), "utf8")).reason, "not_installed")
})

test("a command that exits nonzero is recorded as failed", { skip: !posix }, async (t) => {
  const f = await shimmed("count")
  t.after(() => reapProcessesUnder(f.stateDir))
  // After the runner publishes its terminal stamp, the log can exist before the first line is written.
  const preload = path.join(f.dir, "delay-repair-log.cjs")
  await fs.writeFile(preload, `
const fs = require("node:fs")
const append = fs.appendFileSync
fs.appendFileSync = function(file, ...args) {
  if (file === ${JSON.stringify(path.join(f.stateDir, "repairs.log"))}) {
    fs.closeSync(fs.openSync(file, "a", 0o600))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350)
  }
  return append.call(this, file, ...args)
}
`)
  f.env = { ...f.env, NODE_OPTIONS: `${f.env.NODE_OPTIONS ?? ""} --require ${JSON.stringify(preload)}`.trim() }
  await fs.writeFile(path.join(f.dir, "claude"), "#!/bin/sh\nexit 3\n", { mode: 0o755 })
  await runHarness(f, 4000)
  assert.match(await waitForRefreshLog(f.stateDir, false), /nonzero_exit exit 3; Desk 3\.2\.0-alpha\.153 tried for 3\.2\.0-alpha\.172; took \d+\.\ds\n/u)
})

test("many agents booting together start one refresh", { skip: !posix }, async (t) => {
  const f = await shimmed("count")
  t.after(() => reapProcessesUnder(f.stateDir))
  const results = await Promise.all(Array.from({ length: 12 }, () => runHarness(f, 4000)))
  const started = results.filter((r) => /^start:started$/mu.test(r.stdout)).length
  assert.equal(started, 1, results.map((r) => r.stdout.replace(/\n/gu, " ")).join(" | "))
  assert.equal(await until(() => existsSync(f.log)), true)
  await sleep(300)
  assert.equal(readFileSync(f.log, "utf8"), "run\n", "the command ran exactly once")
})
