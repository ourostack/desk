// Desk's browser (plugins/desk/mcp/web.cjs): fresh or mine, through the Playwright CLI.
// Most tests drive a fake CLI and a fake npm placed where the real ones go, so they run everywhere without a browser.
// With DESK_BROWSER_REAL=1 the last tests install the real playwright-core and drive a real Edge or Chrome.
import { afterEach, beforeEach, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { EventEmitter, once } from "node:events"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import { createRequire } from "node:module"
import * as path from "node:path"
import { PassThrough } from "node:stream"
import { fileURLToPath, pathToFileURL } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { OLD_WEB_LAUNCHER } from "./_old_web_launcher.js"
import { different } from "../_file_identity.js"
import { NO_POSIX_MODES, isWindows } from "../_platform.js"
import { fakeDriver, PASSWORD } from "./_auth_fixtures.js"
import { browserEnv } from "../../../../blackbox/lib/world.mjs"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const repoRoot = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))
const webFile = path.join(repoRoot, "plugins", "desk", "mcp", "web.cjs")
const web = require(webFile)
const auth = require(path.join(repoRoot, "plugins", "desk", "mcp", "web-auth.cjs"))
const catalog = require(path.join(repoRoot, "plugins", "desk", "mcp", "web-catalog.json"))
const sourceOnly = process.env.DESK_BROWSER_SOURCE_ONLY === "1"

// Authenticated tests use a fake driver/runtime, not a credential-bearing host.
// Coverage stays loaded; only its forwarded environment is scoped out of each
// synthetic case, which explicitly supplies unqualified options when testing refusal.
let inheritedNodeOptions
beforeEach(() => {
  inheritedNodeOptions = process.env.NODE_OPTIONS
  delete process.env.NODE_OPTIONS
})
afterEach(() => {
  if (inheritedNodeOptions === undefined) delete process.env.NODE_OPTIONS
  else process.env.NODE_OPTIONS = inheritedNodeOptions
})

const FAKE_CLI = `
const fs = require("fs"), path = require("path")
const args = process.argv.slice(2)
fs.appendFileSync(path.join(__dirname, "calls.log"), JSON.stringify({ args, cwd: process.cwd() }) + "\\n")
const verb = args[1] === "eval" ? args[2] : args[1], mode = process.env.FAKE_CLI_MODE || ""
if (args.includes("clik")) { process.stdout.write("playwright-cli help"); process.stderr.write("Unknown command: clik\\n"); process.exit(1) }
if (verb === "open" && mode === "open-fail") { process.stderr.write("Browser failed\\nline two\\n"); process.exit(1) }
if (verb === "open" && mode === "open-1002") { process.stderr.write("Browser process exited with code 1002\\n"); process.exit(1) }
// "open-stall-once" hangs silently on the first open only, and "open-stall-then-fail" then fails on the second, so a retry is what gets the browser, or not.
const openCalls = verb === "open" ? fs.readFileSync(path.join(__dirname, "calls.log"), "utf8").trim().split("\\n").filter((line) => JSON.parse(line).args[1] === "open").length : 0
if (verb === "open" && (mode === "open-hang" || mode === "open-hang-loud" ||
    (openCalls === 1 && ["open-stall-once", "open-stall-then-fail", "open-stall-exit-zero"].includes(mode)))) {
  // The real CLI traps SIGTERM while it starts its daemon, then exits 0 when stopped.
  if (mode === "open-stall-exit-zero") process.on("SIGTERM", () => process.exit(0))
  setTimeout(() => process.exit(1), 10000)
  const stalled = () => fs.writeFileSync(path.join(__dirname, "stalled-" + openCalls), "")
  if (mode === "open-hang-loud") process.stderr.write("Waiting for the browser\\n", stalled)
  else stalled()
}
if (verb === "open" && mode === "open-stall-then-fail" && openCalls === 2) { process.stderr.write("Browser failed\\nline two\\n"); process.exit(1) }
if (verb === "open" && mode === "open-pw-timeout" && openCalls === 1) { process.stderr.write("TimeoutError: Timeout 450ms exceeded.\\n[err] FAKE_CHROMIUM_LOG_1\\n"); process.exit(1) }
if (verb === "open" && mode.startsWith("open-daemon-err")) {
  const base = process.env.PWTEST_DAEMON_SESSION_DIR
  if (mode !== "open-daemon-err-first-only" || openCalls === 1) {
    fs.mkdirSync(path.join(base, "hash1"), { recursive: true })
    fs.mkdirSync(path.join(base, "hash2"), { recursive: true })
    fs.mkdirSync(path.join(base, "noerr"), { recursive: true })
    fs.writeFileSync(path.join(base, "hash2", "desk.err"), "   \\n")
    if (mode === "open-daemon-err-dup") {
      fs.writeFileSync(path.join(base, "hash1", "desk.err"), "SAME_DAEMON_ERR\\n")
      process.stderr.write("SAME_DAEMON_ERR\\n")
      process.exit(1)
    }
    fs.writeFileSync(path.join(base, "hash1", "desk.err"), "DAEMON_ERR_TRY_" + openCalls + "\\n")
    if (mode === "open-daemon-err-both") {
      if (openCalls === 1) process.stderr.write("TimeoutError: Timeout 450ms exceeded.\\n")
      process.exit(1)
    }
    if (mode === "open-daemon-err-with-stderr") {
      process.stderr.write("CLI_STDERR_LINE\\n")
      process.exit(1)
    }
  }
  process.on("SIGTERM", () => process.exit(0))
  setTimeout(() => {}, 10000)
}
if (verb === "open" && mode === "open-trapped-pipe") {
  process.on("SIGTERM", () => {})
  const holder = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { cwd: path.dirname(process.env.FAKE_PIPE_PID_FILE), detached: true, stdio: ["ignore", "inherit", "inherit"], windowsHide: true })
  holder.unref()
  fs.writeFileSync(process.env.FAKE_PIPE_PID_FILE, String(holder.pid))
  process.stderr.write("TRAPPED_PIPE_REASON\\n")
  setTimeout(() => {}, 10000)
}
if (verb === "snapshot" && mode === "launcher" && fs.existsSync("fake-tab.json") && fs.readFileSync("fake-tab.json", "utf8").includes("zoomus")) process.stdout.write('- button "Join from browser" [ref=f2e4]\\n')
else if (verb === "snapshot" && mode === "web-option") process.stdout.write('- button "Open app" [ref=e3]\\n- link "Join from browser" [ref=e4] [cursor=pointer]:\\n')
else if (verb === "snapshot") process.stdout.write("- generic [ref=e1]\\n")
if (verb === "screenshot" && mode !== "no-picture") { fs.writeFileSync(path.join(process.cwd(), "files", "page-1.png"), "PNG"); process.stdout.write("### Result\\n- [Screenshot](files/page-1.png)\\n") }
// "launcher" is a page on zoom.example.test/app that tries to open an app; any other address holds nothing. "launcher-stuck" is one a dialog holds.
if (mode.startsWith("launcher")) {
  const file = path.join(process.cwd(), "fake-tab.json")
  if (verb === "goto" && /\\/(?:app|popup)$/.test(args[2])) {
    fs.writeFileSync(file, JSON.stringify({ latest: { scheme: "zoomus", host: "zoom.example.test", address: "zoomus://zoom.us/join?confno=SECRET_QUERY" }, told: null, elsewhere: args[2].endsWith("/popup") }))
    fs.mkdirSync(process.env.PWTEST_DAEMON_SESSION_DIR, { recursive: true })
    fs.appendFileSync(path.join(process.env.PWTEST_DAEMON_SESSION_DIR, "app-launches"), ".")
  } else if (verb === "goto") fs.writeFileSync(file, "{}")
  if (verb === "run-code") {
    if (mode === "launcher-stuck") { process.stderr.write("a dialog is open\\n"); process.exit(1) }
    const tab = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}
    const page = { deskLaunch: { told: tab.told || null, tell() { const entry = tab.elsewhere ? null : tab.latest; if (entry) { tab.told = entry; tab.latest = null } return entry } }, context: () => ({ pages: () => [{ deskLaunch: { latest: tab.latest } }] }) }
    process.stdout.write("### Result\\n" + JSON.stringify(eval("(" + args[2] + ")")(page)) + "\\n### Ran Playwright code\\n")
    fs.writeFileSync(file, JSON.stringify(tab))
  }
}
if (verb === "fail-quiet") process.exit(1)
if (verb === "fail-loud") { process.stderr.write("boom\\n"); process.exit(1) }
if (verb === "sleep") setTimeout(() => {}, 10000)
// "daemon" modes start a detached fake daemon that starts a fake browser, as the real CLI does, and print its PID the way the real CLI does.
if (verb === "open" && mode.startsWith("daemon")) {
  const record = path.join(process.cwd(), "daemon.json")
  require("child_process").spawn(process.execPath, [process.env.FAKE_DAEMON_SOURCE, record], { detached: true, stdio: "ignore", windowsHide: true }).unref()
  for (const begun = Date.now(); !fs.existsSync(record); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)) {
    if (Date.now() - begun > 15000) { process.stderr.write("the fake daemon did not start\\n"); process.exit(1) }
  }
  const { daemon } = JSON.parse(fs.readFileSync(record, "utf8"))
  if (mode === "daemon-open-fail") { process.stderr.write("Daemon pid=" + daemon + ": Daemon process exited with code 1\\n"); process.exit(1) }
  process.stdout.write("### Browser \`desk\` opened with pid " + daemon + ".\\n")
}
// A well-behaved close stops the daemon and its browser; "daemon-leak" leaves both running, as a real browser on a copied profile did.
if (verb === "close" && mode === "daemon") {
  const { daemon, browser } = JSON.parse(fs.readFileSync(path.join(process.cwd(), "daemon.json"), "utf8"))
  for (const pid of [browser, daemon]) process.kill(pid)
  while ([browser, daemon].some((pid) => { try { process.kill(pid, 0); return true } catch { return false } })) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
}
// The PID of a process that is gone by the time Desk looks.
if (verb === "open" && mode === "ghost") process.stdout.write("### Browser \`desk\` opened with pid " + process.pid + ".\\n")
`

const FAKE_DAEMON = `
const fs = require("fs")
const browser = require("child_process").spawn(process.execPath, [process.env.FAKE_BROWSER_SOURCE], { stdio: "ignore", windowsHide: true })
fs.appendFileSync(process.env.FAKE_DAEMON_LOG, process.pid + " " + browser.pid + "\\n")
fs.writeFileSync(process.argv[2] + ".tmp", JSON.stringify({ daemon: process.pid, browser: browser.pid }))
fs.renameSync(process.argv[2] + ".tmp", process.argv[2])
setInterval(() => {}, 1000)
`

const FAKE_NPM = `
const fs = require("fs"), path = require("path")
const mode = process.env.FAKE_NPM_MODE
const cli = (root) => { const dir = path.join(root, "node_modules", "playwright-core", "lib", "tools", "cli-client"); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "cli.js"), fs.readFileSync(process.env.FAKE_CLI_SOURCE)) }
if (mode === "fail") { process.stderr.write("npm ERR! network\\nnpm ERR! offline\\n"); process.exit(1) }
if (mode === "fail-quiet") process.exit(1)
if (mode === "empty") process.exit(0)
if (mode === "slow") { setTimeout(() => { cli(process.cwd()) }, 300); return }
cli(process.cwd())
if (mode === "race-ok") cli(process.env.FAKE_FINAL)
if (mode === "race-broken") { fs.mkdirSync(process.env.FAKE_FINAL, { recursive: true }); fs.writeFileSync(path.join(process.env.FAKE_FINAL, "junk"), "x") }
`

const browserExe = isWindows ? "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe" : "/fake/msedge"
const onlyEdge = (file) => file === browserExe || file.endsWith(path.posix.join("Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge")) || file === "/opt/microsoft/msedge/msedge" || /Microsoft[\\/]Edge[\\/]Application[\\/]msedge\.exe$/u.test(file)

async function setup({ cli = true, mode = "", npmMode, platform } = {}) {
  const root = await mkTempRoot("desk-web-test-")
  const state = path.join(root, "state")
  const tmp = path.join(root, "tmp")
  fs.mkdirSync(tmp)
  const cliSource = path.join(root, "fake-cli.js")
  fs.writeFileSync(cliSource, FAKE_CLI)
  const npm = path.join(root, "fake-npm.js")
  fs.writeFileSync(npm, FAKE_NPM)
  const daemonSource = path.join(root, "fake-daemon.js")
  fs.writeFileSync(daemonSource, FAKE_DAEMON)
  const browserSource = path.join(root, "fake-browser.js")
  fs.writeFileSync(browserSource, "setInterval(() => {}, 1000)\n")
  const installDir = path.join(state, `playwright-core-${web.PLAYWRIGHT_VERSION}`)
  const cliDir = path.join(installDir, "node_modules", "playwright-core", "lib", "tools", "cli-client")
  if (cli) {
    fs.mkdirSync(cliDir, { recursive: true })
    fs.copyFileSync(cliSource, path.join(cliDir, "cli.js"))
  }
  const profiles = path.join(root, "profiles")
  // Only the stub drivers see this empty directory. It contains no keychain.
  fs.mkdirSync(path.join(root, "Library", "Keychains"), { recursive: true })
  const env = { ...process.env, DESK_BROWSER_STATE_DIR: state, FAKE_CLI_MODE: mode, FAKE_CLI_SOURCE: cliSource, FAKE_DAEMON_SOURCE: daemonSource, FAKE_BROWSER_SOURCE: browserSource, FAKE_DAEMON_LOG: path.join(root, "daemons.log"), FAKE_NPM_MODE: npmMode ?? "ok", FAKE_FINAL: installDir }
  if (platform === "win32") env.PROGRAMFILES = "C:\\Program Files"
  env.HOME = root
  const options = {
    env, tmpDir: tmp, npmCli: npm, exists: onlyEdge, platform: platform ?? process.platform,
    authDriver: fakeDriver().driver,
    windowsIdentityReader: async () => "S-1-5-21-100-200-300-1001",
    runtimeStateReader: () => ({ execArgv: [], inspectorActive: false }),
    profileRoots: { msedge: path.join(profiles, "edge"), chrome: path.join(profiles, "chrome") },
  }
  const calls = () => {
    const log = path.join(cliDir, "calls.log")
    return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []
  }
  return { root, state, tmp, options, calls, installDir, cliDir, profiles }
}

function makeProfile(rootDir, { lastUsed = "Profile 1", withProfile = true } = {}) {
  fs.mkdirSync(rootDir, { recursive: true })
  fs.writeFileSync(path.join(rootDir, "Local State"), JSON.stringify({ profile: { last_used: lastUsed } }))
  if (!withProfile) return
  const profile = path.join(rootDir, lastUsed)
  fs.mkdirSync(path.join(profile, "Network"), { recursive: true })
  fs.writeFileSync(path.join(profile, "Network", "Cookies"), "cookies")
  fs.writeFileSync(path.join(profile, "Preferences"), "{}")
  for (const skipped of ["Cache", "Sessions", "Extensions"]) {
    fs.mkdirSync(path.join(profile, skipped))
    fs.writeFileSync(path.join(profile, skipped, "data"), "x")
  }
}

const text = (result) => result.content[0].text
const json = (result) => {
  const raw = text(result)
  assert.equal(result.isError, false, `expected JSON success reply, got error (${result.structuredContent?.code ?? "no code"}): ${raw}`)
  try {
    return JSON.parse(raw)
  } catch (error) {
    assert.fail(`expected JSON reply, got invalid JSON (${error.message}): ${raw}`)
  }
}

// ---- pure helpers ----

test("the catalog lists exactly the two browser tools", () => {
  assert.deepEqual(catalog.tools.map((tool) => tool.name), web.BROWSER_TOOL_NAMES)
  assert.deepEqual(catalog.tools[0].inputSchema.properties.browser.enum, ["fresh", "mine"])
})

test("no tool text claims that eval, run-code or raw commands are refused", () => {
  const text = JSON.stringify(catalog)
  assert.doesNotMatch(text, /raw (commands?|operations?) (is|are) refused|refuses? (raw|eval|run-code)|(eval|run-code)[^.]{0,40}(refused|unavailable|not available)/iu)
  assert.match(catalog.tools[1].description, /eval and run-code return what the script returns/u)
  assert.doesNotMatch(fs.readFileSync(webFile, "utf8"), /raw commands are refused/u)
})

test("the open reply says which Desk and which plugin folder served it", async () => {
  const { options, tmp, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const pluginRoot = path.join(tmp, "plugin")
  fs.mkdirSync(pluginRoot)
  fs.writeFileSync(path.join(pluginRoot, "plugin.json"), JSON.stringify({ name: "desk", version: "7.6.5" }))
  const controller = web.createController({ ...options, pluginRoot })
  const opened = json(await controller.call("browser_context", { action: "open" }))
  try { assert.deepEqual(opened.runtime, { plugin: { name: "desk", version: "7.6.5" }, plugin_root: pluginRoot }) } finally { await controller.closeAll() }
  const bare = web.createController({ ...options, pluginRoot: path.join(tmp, "none") })
  const second = json(await bare.call("browser_context", { action: "open" }))
  try { assert.deepEqual(second.runtime, { plugin: { name: "desk", version: null }, plugin_root: path.join(tmp, "none") }) } finally { await bare.closeAll() }
  const own = web.createController(options)
  const mine = json(await own.call("browser_context", { action: "open", browser: "mine" }))
  try {
    assert.equal(mine.runtime.plugin_root, path.join(repoRoot, "plugins", "desk"))
    assert.match(mine.runtime.plugin.version, /^\d+\.\d+\.\d+/u)
  } finally { await own.closeAll() }
})

test("profileRoot names each browser's profile folder on each platform", () => {
  assert.equal(web.profileRoot("msedge", "win32", { LOCALAPPDATA: "C:\\L" }, "C:\\H"), "C:\\L\\Microsoft\\Edge\\User Data")
  assert.equal(web.profileRoot("chrome", "win32", {}, "C:\\H"), "C:\\H\\AppData\\Local\\Google\\Chrome\\User Data")
  assert.equal(web.profileRoot("msedge", "darwin", {}, "/Users/a"), path.join("/Users/a", "Library", "Application Support", "Microsoft Edge"))
  assert.equal(web.profileRoot("chrome", "darwin", {}, "/Users/a"), path.join("/Users/a", "Library", "Application Support", "Google/Chrome"))
  assert.equal(web.profileRoot("msedge", "linux", {}, "/home/a"), path.join("/home/a", ".config", "microsoft-edge"))
  assert.equal(web.profileRoot("chrome", "linux", { XDG_CONFIG_HOME: "/x" }, "/home/a"), path.join("/x", "google-chrome"))
})

test("npmCli finds the npm beside this Node and reports none beside a missing one", () => {
  assert.ok(web.npmCli(process.execPath, process.platform, (file) => fs.existsSync(file)))
  assert.equal(web.npmCli(path.join(repoRoot, "no-such-node"), "linux", () => false), null)
  assert.equal(web.npmCli("C:\\n\\node.exe", "win32", (file) => file === "C:\\n\\node_modules\\npm\\bin\\npm-cli.js"), "C:\\n\\node_modules\\npm\\bin\\npm-cli.js")
})

test("copyProfile copies the last-used profile and Local State, skipping caches, extensions and open tabs", async () => {
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const dest = path.join(root, "dest")
  assert.deepEqual(web.copyProfile(source, dest), { name: "Profile 1", skipped: [] })
  assert.ok(fs.existsSync(path.join(dest, "Local State")))
  assert.equal(fs.readFileSync(path.join(dest, "Profile 1", "Network", "Cookies"), "utf8"), "cookies")
  for (const skipped of ["Cache", "Sessions", "Extensions"]) assert.equal(fs.existsSync(path.join(dest, "Profile 1", skipped)), false, skipped)
})

const onMac = async (work) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")
  Object.defineProperty(process, "platform", { value: "darwin" })
  try { return await work() } finally { Object.defineProperty(process, "platform", platform) }
}

test("copyProfile leaves cookies encrypted and lists the ones the opened browser should load", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const cookies = path.join(source, "Profile 1", "Network", "Cookies")
  fs.rmSync(cookies)
  const db = new DatabaseSync(cookies)
  db.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER, top_frame_site_key TEXT)")
  const insert = db.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)")
  const sealed = Buffer.from("v11-sealed-by-the-browser")
  const at = (days) => (Math.floor(Date.now() / 1000) + 11644473600 + days * 86400) * 1000000
  insert.run("github.com", "user_session", "", sealed, at(1), "")
  insert.run("github.com", "expired", "", sealed, at(-1), "")
  insert.run("github.com", "until_quit", "", sealed, 0, "")
  insert.run("embed.example", "partitioned", "", sealed, at(1), "https://top.example")
  insert.run("plain.example", "plain", "yes", Buffer.alloc(0), at(1), "")
  db.close()
  const before = fs.readFileSync(cookies)
  const dest = path.join(root, "dest")
  const copied = await onMac(() => web.copyProfile(source, dest, "Microsoft Edge"))
  assert.deepEqual(copied.encryptedCookies.map((row) => ({ ...row })), [{ domain: "github.com", name: "user_session" }])
  const copy = new DatabaseSync(path.join(dest, "Profile 1", "Network", "Cookies"))
  const row = copy.prepare("SELECT value, encrypted_value AS sealed FROM cookies WHERE name = 'user_session'").get()
  copy.close()
  assert.equal(row.value, "")
  assert.deepEqual(Buffer.from(row.sealed), sealed)
  assert.deepEqual(fs.readFileSync(cookies), before)
  fs.writeFileSync(cookies, "not a database")
  const unknown = await onMac(() => web.copyProfile(source, path.join(root, "dest2"), "Microsoft Edge"))
  assert.equal(unknown.uninspectedCookies, 1)
  assert.equal(unknown.encryptedCookies, undefined)
  assert.match(web.sessionWarning(undefined, 1), /^COOKIES_NOT_INSPECTED: 1 copied cookie file\(s\).*unknown\./)
})

test("Desk's browser never asks the macOS keychain for anything, which could put a password box on an empty screen", () => {
  const source = fs.readFileSync(new URL("../../../../../plugins/desk/mcp/web.cjs", import.meta.url), "utf8")
  assert.doesNotMatch(source, /find-generic-password|find-internet-password|["']security["']|Safe Storage/)
})

for (const browser of ["fresh", "mine"]) {
  test(`macOS says a test app's HOME can bring up a keychain dialog before launching ${browser}, and the same call again opens it (#3302)`, async () => {
    const { root, options, profiles, calls } = await setup({ platform: "darwin" })
    makeProfile(path.join(profiles, "edge"))
    const native = fakeDriver()
    const home = path.join(root, "app-home")
    fs.mkdirSync(home)
    const controller = web.createController({ ...options, homeDir: root, env: { ...options.env, HOME: home }, authDriver: native.driver })
    const open = () => controller.call("browser_context", { action: "open", browser })
    try {
      const told = await open()
      assert.equal(told.isError, true)
      assert.equal(told.structuredContent.code, "browser_home_unsafe")
      assert.match(text(told), /^Make the same call again to open the browser anyway\. Desk's HOME has no keychain folder.*restart Desk with the Mac account's normal HOME/u)
      assert.ok(!text(told).includes(home))
      assert.deepEqual(calls(), [])
      assert.deepEqual(native.calls, [])
      const opened = await open()
      assert.equal(opened.isError, false, text(opened))
      assert.equal((await open()).structuredContent.code, "browser_home_unsafe", "each new browser can bring the dialog up, so each is told")
    } finally { await controller.closeAll() }
  })
}

test("opens sent together are both told, a new hazard still gets its word, and a note goes stale after 10 minutes", async () => {
  const { root, options, profiles } = await setup({ platform: "darwin" })
  makeProfile(path.join(profiles, "edge"))
  const home = path.join(root, "app-home")
  fs.mkdirSync(home)
  let active = false
  const native = fakeDriver()
  const controller = web.createController({ ...options, homeDir: root, env: { ...options.env, HOME: home }, authDriver: native.driver, runtimeStateReader: () => ({ execArgv: [], inspectorActive: active }) })
  const open = () => controller.call("browser_context", { action: "open", browser: "mine" })
  try {
    for (const told of await Promise.all([open(), open()])) assert.equal(told.structuredContent.code, "browser_home_unsafe")
    assert.deepEqual(native.calls, [], "no browser started before the note was read")
    active = true
    const debugging = await open()
    assert.equal(debugging.structuredContent.code, "browser_debugging_on")
    assert.doesNotMatch(text(debugging), /keychain/u, "HOME was already told")
    const now = Date.now
    Date.now = () => now() + 601000
    try { assert.equal((await open()).structuredContent.code, "browser_home_unsafe", "another chat may be asking by now") } finally { Date.now = now }
    for (const note of Object.values(controller.settings.openNoted.mine)) note.since = Date.now()
    assert.equal((await open()).isError, false)
  } finally { await controller.closeAll() }
})

test("only macOS needs a Keychains directory in the browser's HOME", async () => {
  const { root, options } = await setup()
  const home = path.join(root, "app-home")
  fs.mkdirSync(path.join(home, "Library"), { recursive: true })
  fs.writeFileSync(path.join(home, "Library", "Keychains"), "")
  for (const [platform, HOME, refused] of [["darwin", home, true], ["darwin", "", true], ["darwin", root, false], ["linux", home, false]]) {
    const controller = web.createController({ ...options, platform, env: { ...options.env, HOME } })
    const result = await controller.call("browser_context", { action: "open" })
    assert.equal(result.isError, refused, text(result))
    await controller.closeAll()
  }
})

test("Mac browser tests keep both the app and Desk state isolated and refuse a shared account", async (t) => {
  const { root } = await setup()
  const home = path.join(root, "app".repeat(35))
  const app = { HOME: home, DESK_PLUGIN_ROOT: "fixture", PWTEST_SOCKETS_DIR: home }
  const host = { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" }
  const account = { username: "runner", homedir: root }
  t.mock.method(os, "userInfo", () => account)
  t.mock.method(os, "tmpdir", () => root)
  await onMac(() => {
    assert.throws(() => browserEnv(home, app, { host: {} }), /disposable/)
    assert.throws(() => browserEnv(home, app, { host, mine: true }), /without --mine/)
    assert.throws(() => browserEnv(home, app, { host: { ...host, DESK_BROWSER_SOURCE_ONLY: "1" } }), /disposable/)
    const browser = browserEnv(home, app, { host })
    assert.equal(browser.HOME, root)
    assert.equal(browser.TMPDIR, home)
    assert.equal(app.HOME, home)
    assert.equal(browser.DESK_PLUGIN_ROOT, app.DESK_PLUGIN_ROOT)
    const sockets = browser.PWTEST_SOCKETS_DIR
    assert.equal(path.dirname(sockets), root)
    // The runner's 60-byte temp path must leave room for the CLI socket and the terminating NUL.
    assert.ok(60 + Buffer.byteLength(`/${path.basename(sockets)}/cli/0123456789abcdef-desk.sock`) <= 103)
    if (!isWindows) assert.equal(fs.statSync(sockets).mode & 0o777, 0o700)
    assert.notEqual(browserEnv(home, app, { host }).PWTEST_SOCKETS_DIR, sockets)
    for (const key of ["DESK_BROWSER_STATE_DIR", "npm_config_userconfig", "npm_config_cache"]) {
      assert.ok(browser[key].startsWith(home + path.sep), key)
    }
    account.username = "person"
    assert.throws(() => browserEnv(home, app, { host }), /disposable/)
  })
})

test("copyProfile falls back to Default for a missing, unsafe or malformed last_used", async () => {
  const { root } = await setup()
  for (const [index, localState] of [{ profile: { last_used: "../x" } }, { profile: { last_used: ".." } }, { profile: { last_used: 5 } }, {}].entries()) {
    const source = path.join(root, `src${index}`)
    fs.mkdirSync(path.join(source, "Default"), { recursive: true })
    fs.writeFileSync(path.join(source, "Local State"), JSON.stringify(localState))
    assert.equal(web.copyProfile(source, path.join(root, `dest${index}`)).name, "Default")
  }
})

test("copyProfile excludes saved-login stores and companions without changing cookies or encryption metadata", async () => {
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const localState = JSON.stringify({ profile: { last_used: "Profile 1" }, os_crypt: { encrypted_key: "synthetic-cookie-key" } })
  fs.writeFileSync(path.join(source, "Local State"), localState)
  const profile = path.join(source, "Profile 1")
  const passwords = [
    "Login Data", "Login Data-journal", "Login Data-wal", "Login Data-shm",
    "Login Data For Account", "Login Data For Account-journal", "Login Data For Account-wal", "Login Data For Account-shm",
    "Login Data.bak", "Login Data Backup", "login data-wal",
  ]
  for (const folder of [profile, path.join(profile, "Network")]) {
    for (const name of passwords) fs.writeFileSync(path.join(folder, name), "synthetic-saved-login")
  }
  fs.writeFileSync(path.join(profile, "Network", "Cookies-wal"), "synthetic-cookie-wal")
  fs.writeFileSync(path.join(profile, "Network", "Cookies-shm"), "synthetic-cookie-shm")
  fs.mkdirSync(path.join(profile, "Local Storage"))
  fs.writeFileSync(path.join(profile, "Local Storage", "session"), "synthetic-session")
  const dest = path.join(root, "dest")
  assert.deepEqual(web.copyProfile(source, dest), { name: "Profile 1", skipped: [] })
  assert.equal(fs.readFileSync(path.join(dest, "Local State"), "utf8"), localState)
  const copied = path.join(dest, "Profile 1")
  for (const folder of [copied, path.join(copied, "Network")]) {
    for (const name of passwords) assert.equal(fs.existsSync(path.join(folder, name)), false, name)
  }
  assert.equal(fs.readFileSync(path.join(copied, "Network", "Cookies"), "utf8"), "cookies")
  assert.equal(fs.readFileSync(path.join(copied, "Network", "Cookies-wal"), "utf8"), "synthetic-cookie-wal")
  assert.equal(fs.readFileSync(path.join(copied, "Network", "Cookies-shm"), "utf8"), "synthetic-cookie-shm")
  assert.equal(fs.readFileSync(path.join(copied, "Local Storage", "session"), "utf8"), "synthetic-session")
  for (const name of passwords) assert.equal(fs.readFileSync(path.join(profile, name), "utf8"), "synthetic-saved-login")
})

test("copyProfile does not follow aliases to saved-login stores", { skip: isWindows ? "symlink creation requires Windows privileges" : false }, async () => {
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const profile = path.join(source, "Profile 1")
  fs.writeFileSync(path.join(profile, "Login Data"), "synthetic-saved-login")
  fs.symlinkSync("Login Data", path.join(profile, "saved-login-alias"))
  const dest = path.join(root, "dest")
  assert.deepEqual(web.copyProfile(source, dest), { name: "Profile 1", skipped: ["saved-login-alias"] })
  assert.equal(fs.existsSync(path.join(dest, "Profile 1", "saved-login-alias")), false)
  assert.equal(fs.readFileSync(path.join(profile, "saved-login-alias"), "utf8"), "synthetic-saved-login")
})

test("copyProfile excludes multiply-linked aliases regardless of name order or inventory", async () => {
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const profile = path.join(source, "Profile 1")
  const store = path.join(profile, "Login Data")
  fs.writeFileSync(store, "synthetic-saved-login")
  for (const name of ["000-before", "zzz-after"]) fs.linkSync(store, path.join(profile, name))
  const outside = path.join(root, "outside-store")
  fs.writeFileSync(outside, "synthetic-outside-store")
  fs.mkdirSync(path.join(profile, "nested"))
  fs.linkSync(outside, path.join(profile, "nested", "ordinary"))
  const dest = path.join(root, "dest")
  const copied = web.copyProfile(source, dest)
  for (const name of ["000-before", "zzz-after", "nested/ordinary"]) {
    assert.equal(fs.existsSync(path.join(dest, "Profile 1", name)), false, name)
    assert.ok(copied.skipped.includes(name))
  }
  assert.equal(fs.readFileSync(path.join(dest, "Profile 1", "Network", "Cookies"), "utf8"), "cookies")
})

test("copyProfile copies hard-linked essential files and says they have other names", async () => {
  const { root } = await setup()
  for (const [index, relative] of ["Local State", "Profile 1/Network/Cookies", "Profile 1/Network/Cookies-wal"].entries()) {
    const source = path.join(root, `src${index}`)
    makeProfile(source)
    const file = path.join(source, relative)
    if (!fs.existsSync(file)) fs.writeFileSync(file, "synthetic-cookie-companion")
    fs.linkSync(file, path.join(root, `alias${index}`))
    const dest = path.join(root, `dest${index}`)
    const copied = web.copyProfile(source, dest)
    assert.deepEqual(copied.links, [`${relative.replace("Profile 1/", "")} is a hard link, one file with 2 names, and the file system does not say where the others are`])
    assert.deepEqual(fs.readFileSync(path.join(dest, relative)), fs.readFileSync(file))
  }
})

test("copyProfile binds Local State to its opened identity before reading bytes", async () => {
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const originalStat = fs.fstatSync
  const originalRead = fs.readFileSync
  let reads = 0
  fs.fstatSync = (...args) => {
    const stat = originalStat(...args)
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: different(stat.ino) })
  }
  fs.readFileSync = (...args) => { reads++; return originalRead(...args) }
  try {
    assert.throws(() => web.copyProfile(source, path.join(root, "dest")), /COPY_SOURCE_POLICY/u)
    assert.equal(reads, 0)
  } finally {
    fs.fstatSync = originalStat
    fs.readFileSync = originalRead
  }
})

test("a file replaced by another while Desk reads it is never copied", async () => {
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const originalStat = fs.fstatSync
  let stats = 0
  // Each read checks the open file before and after; only the check after finds another file.
  fs.fstatSync = (...args) => {
    const stat = originalStat(...args)
    return ++stats % 2 ? stat : Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: different(stat.ino) })
  }
  try {
    assert.throws(() => web.copyProfile(source, path.join(root, "dest")),
      /COPY_SOURCE_POLICY: .* kept changing while Desk copied it: diagnostic local_state \/ fstat \/ identity_mismatch \/ IDENTITY_CHANGED\. No authenticated copy was opened\.$/u)
    assert.equal(stats, 6, "it tried three times")
  } finally { fs.fstatSync = originalStat }
})

test("a link to a file with other names says both", { skip: isWindows }, async () => {
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const target = path.join(fs.realpathSync(root), "elsewhere")
  fs.renameSync(path.join(source, "Local State"), target)
  fs.linkSync(target, path.join(root, "alias"))
  fs.symlinkSync(target, path.join(source, "Local State"))
  assert.deepEqual(web.copyProfile(source, path.join(root, "dest")).links,
    [`Local State is a link to ${target}; that file is a hard link, one file with 2 names, and the file system does not say where the others are`])
})

test("mine opens with linked Local State, cookie file and Network folder, and says where each leads", { skip: isWindows }, async () => {
  const { options, profiles, root } = await setup()
  const real = path.join(fs.realpathSync(root), "elsewhere")
  fs.mkdirSync(real)
  for (const relative of ["Local State", "Profile 1/Network/Cookies", "Profile 1/Network", "Profile 1"]) {
    const edge = path.join(profiles, "edge")
    removeTreeSync(edge)
    makeProfile(edge)
    const target = path.join(real, relative.replace("/", "-").replace("/", "-"))
    fs.renameSync(path.join(edge, relative), target)
    fs.symlinkSync(target, path.join(edge, relative))
    const controller = web.createController({ ...options, authDriver: fakeDriver().driver })
    try {
      const opened = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
      const label = relative === "Profile 1" ? relative : relative.replace("Profile 1/", "")
      assert.equal(opened.copyLinks, `This copy holds what these profile links lead to. ${label} is a link to ${target}.`)
      const profile = path.join(options.tmpRoot || path.join(root, "tmp"), `desk-browser-${opened.contextId}`, "profile")
      assert.equal(fs.readFileSync(path.join(profile, "Profile 1", "Network", "Cookies"), "utf8"), "cookies")
      assert.equal(fs.lstatSync(path.join(profile, relative)).isSymbolicLink(), false, "the copy is a real file, not a link to the person's")
    } finally { await controller.closeAll() }
  }
})

test("a linked cookie database brings the sign-ins still in the -wal beside the real file", { skip: isWindows }, async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const linked = path.join(source, "Profile 1", "Network", "Cookies")
  fs.rmSync(linked)
  const folder = path.join(fs.realpathSync(root), "elsewhere")
  fs.mkdirSync(folder)
  const real = path.join(folder, "session.db")
  new DatabaseSync(real).close()
  fs.writeFileSync(real, "")
  fs.symlinkSync(real, linked)
  // Opened through the link, as the browser does: SQLite puts -wal and -shm beside the real file.
  const db = new DatabaseSync(linked)
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB);")
    db.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?)").run(".example.test", "recent", "", Buffer.from("v10synthetic"))
    assert.ok(fs.existsSync(`${real}-wal`))
    assert.equal(fs.existsSync(`${linked}-wal`), false)
    const copied = await onMac(() => web.copyProfile(source, path.join(root, "dest"), "Microsoft Edge"))
    assert.deepEqual(copied.links, [`Network/Cookies is a link to ${real}`])
    assert.deepEqual(copied.encryptedCookies.map((row) => ({ ...row })), [{ domain: ".example.test", name: "recent" }])
    assert.equal(copied.uninspectedCookies, undefined)
  } finally { db.close() }
})

test("a link that leads to a saved-password file is never copied, whatever the link is called", { skip: isWindows }, async () => {
  const { root } = await setup()
  const store = path.join(fs.realpathSync(root), "Login Data For Account")
  fs.writeFileSync(store, "synthetic-saved-login")
  for (const [index, name] of ["Cookies", "Cookies-wal", "Cookies.bak"].entries()) {
    const source = path.join(root, `src${index}`)
    makeProfile(source)
    const file = path.join(source, "Profile 1", "Network", name)
    fs.rmSync(file, { force: true })
    fs.symlinkSync(store, file)
    const dest = path.join(root, `dest${index}`)
    const copied = web.copyProfile(source, dest)
    assert.deepEqual(copied.links, [`Network/${name} is a link to ${store}, a saved-password file, so Desk left it out`])
    assert.equal(copied.missingCookies, name === "Cookies" ? true : undefined)
    assert.equal(fs.existsSync(path.join(dest, "Profile 1", "Network", name)), false)
  }
  const linkedFolder = path.join(root, "src-network")
  makeProfile(linkedFolder)
  const folder = path.join(fs.realpathSync(root), "Login Data Folder")
  fs.renameSync(path.join(linkedFolder, "Profile 1", "Network"), folder)
  fs.symlinkSync(folder, path.join(linkedFolder, "Profile 1", "Network"))
  const without = web.copyProfile(linkedFolder, path.join(root, "dest-network"))
  assert.deepEqual(without.links, [`Network is a link to ${folder}, a saved-password file, so Desk left it out`])
  assert.equal(without.missingCookies, true)
  assert.equal(fs.existsSync(path.join(root, "dest-network", "Profile 1", "Network")), false)
  for (const [relative, role] of [["Local State", "local_state"], ["Profile 1", "profile_dir"]]) {
    const source = path.join(root, `src-${role}`)
    makeProfile(source)
    removeTreeSync(path.join(source, relative))
    fs.symlinkSync(store, path.join(source, relative))
    assert.throws(() => web.copyProfile(source, path.join(root, `dest-${role}`)),
      new RegExp(`COPY_SOURCE_POLICY: .* is a link to a saved-password file, which Desk leaves out: diagnostic ${role} / lstat / policy_violation / PASSWORD_STORE\\. No authenticated copy was opened\\.$`, "u"))
  }
})

test("a cookie link that leads nowhere fails, and a Network link back to its own profile does not loop", { skip: isWindows }, async () => {
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const cookie = path.join(source, "Profile 1", "Network", "Cookies")
  fs.rmSync(cookie)
  fs.symlinkSync(path.join(root, "gone"), cookie)
  assert.throws(() => web.copyProfile(source, path.join(root, "dest")), /needs gave a read error: diagnostic cookie_main \/ lstat \/ filesystem_error \/ ENOENT\. No authenticated copy was opened\.$/u)
  const network = path.join(source, "Profile 1", "Network")
  removeTreeSync(network)
  fs.symlinkSync("../Profile 1", network)
  assert.ok(web.copyProfile(source, path.join(root, "dest-loop")).skipped.includes("Network/Network"))
})

test("Local State that settles is read again, and one that keeps being replaced fails", async () => {
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const original = fs.fstatSync
  for (const [times, name] of [[1, "once"], [Infinity, "always"]]) {
    let changes = 0
    fs.fstatSync = (...args) => {
      const stat = original(...args)
      return ++changes <= times ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: different(stat.ino) }) : stat
    }
    try {
      if (times === 1) assert.equal(web.copyProfile(source, path.join(root, name)).name, "Profile 1")
      else assert.throws(() => web.copyProfile(source, path.join(root, name)), /needs kept changing while Desk copied it: diagnostic local_state/u)
    } finally { fs.fstatSync = original }
  }
})

test("copyProfile names an operating-system read block instead of a profile policy failure", async () => {
  const { root } = await setup()
  const blocked = (code) => Object.assign(new Error(`${code}: operation not permitted`), { code })
  for (const [index, [code, target]] of [["EPERM", /Local State$/u], ["EACCES", /Local State$/u], ["EPERM", /Cookies$/u]].entries()) {
    const source = path.join(root, `perm${index}`)
    makeProfile(source)
    const original = fs.openSync
    fs.openSync = (file, ...args) => {
      if (target.test(String(file))) throw blocked(code)
      return original(file, ...args)
    }
    try {
      const dest = path.join(root, `perm${index}-copy`)
      assert.throws(() => web.copyProfile(source, dest, "Microsoft Edge"), (error) => {
        assert.match(error.message, /^COPY_SOURCE_PERMISSION: The operating system blocked reading your Microsoft Edge profile/u)
        assert.match(error.message, /No authenticated copy was opened\.$/u)
        return true
      })
      if (index < 2) assert.equal(fs.existsSync(path.join(dest, "Local State")), false)
    } finally { fs.openSync = original }
  }
  const listed = path.join(root, "perm-list")
  makeProfile(listed)
  const originalList = fs.readdirSync
  fs.readdirSync = (dir, ...args) => {
    if (String(dir).startsWith(listed)) throw blocked("EPERM")
    return originalList(dir, ...args)
  }
  try { assert.throws(() => web.copyProfile(listed, path.join(root, "perm-list-copy")), /COPY_SOURCE_PERMISSION: .*your browser profile/u) }
  finally { fs.readdirSync = originalList }
  const other = path.join(root, "other-list")
  makeProfile(other)
  fs.readdirSync = (dir, ...args) => {
    if (String(dir).startsWith(other)) throw blocked("EIO")
    return originalList(dir, ...args)
  }
  try {
    assert.throws(() => web.copyProfile(other, path.join(root, "other-list-copy")), (error) => {
      assert.equal(error.code, "EIO")
      return true
    })
  } finally { fs.readdirSync = originalList }
})

test("copyProfile suggests permission review without claiming a cause or granting OS access", async () => {
  const { root } = await setup()
  const platform = Object.getOwnPropertyDescriptor(process, "platform")
  const original = fs.openSync
  fs.openSync = (file, ...args) => {
    if (/Local State$/u.test(String(file))) throw Object.assign(new Error("EPERM"), { code: "EPERM" })
    return original(file, ...args)
  }
  try {
    for (const [os, fix] of [["darwin", /Full Disk Access may be relevant, but is not a guaranteed fix/u], ["linux", /review the host process's profile-folder access and system policy/u]]) {
      Object.defineProperty(process, "platform", { ...platform, value: os })
      const source = path.join(root, `os-${os}`)
      makeProfile(source)
      assert.throws(() => web.copyProfile(source, path.join(root, `os-${os}-copy`), "Microsoft Edge"), (error) => {
        assert.match(error.message, fix)
        assert.match(error.message, /does not identify the exact permission or policy/u)
        assert.match(error.message, /Desk cannot grant OS access/u)
        assert.match(error.message, /do not switch identity or transport, or control the person's browser or desktop as a fallback/u)
        return true
      })
    }
  } finally {
    Object.defineProperty(process, "platform", platform)
    fs.openSync = original
  }
})

test("copyProfile still omits a nonessential file the operating system blocks", async () => {
  const { root } = await setup()
  const source = path.join(root, "src")
  makeProfile(source)
  const original = fs.openSync
  fs.openSync = (file, ...args) => {
    if (/Preferences$/u.test(String(file))) throw Object.assign(new Error("EPERM"), { code: "EPERM" })
    return original(file, ...args)
  }
  try {
    const copied = web.copyProfile(source, path.join(root, "dest"))
    assert.ok(copied.skipped.includes("Preferences"))
  } finally { fs.openSync = original }
})

test("mine opens when the file system gives no usable file number, and says which files it could not check", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const original = fs.fstatSync
  fs.fstatSync = (...args) => {
    const stat = original(...args)
    return typeof stat.ino === "bigint" ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: 0n }) : stat
  }
  const controller = web.createController({ ...options, authDriver: fakeDriver().driver })
  try {
    const opened = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
    assert.match(opened.copyUnchecked, /^Desk could not check that it read the same file throughout, .*: Local State, Network\/Cookies\. Each one read whole/u)
    assert.equal(opened.copyLinks, undefined)
  } finally {
    fs.fstatSync = original
    await controller.closeAll()
  }
})

// ---- the controller with a fake CLI ----

test("mine uses the owned native API and never opens or closes the CLI", async () => {
  const { options, profiles, calls } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  const controller = web.createController({ ...options, authDriver: native.driver })
  const opened = await controller.call("browser_context", { action: "open", browser: "mine" })
  assert.equal(opened.isError, false, text(opened))
  assert.equal(native.calls.filter((call) => call[0] === "launchPersistentContext").length, 1)
  assert.equal(calls().length, 0)
  await controller.closeAll()
  assert.equal(native.calls.filter((call) => call[0] === "context.close").length, 1)
  assert.equal(calls().length, 0)
})

test("mine open on macOS warns when the browser did not load copied sign-ins, and says nothing when it loaded them all", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const { options, profiles } = await setup()
  const edge = path.join(profiles, "edge")
  makeProfile(edge)
  const cookies = path.join(edge, "Profile 1", "Network", "Cookies")
  fs.rmSync(cookies)
  const db = new DatabaseSync(cookies)
  db.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB)")
  const insert = db.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?)")
  for (const name of ["user_session", "logged_in"]) insert.run("github.com", name, "", Buffer.from("v11sealed-by-the-running-browser"))
  db.close()
  const native = fakeDriver()
  await onMac(async () => {
    const controller = web.createController({ ...options, authDriver: native.driver })
    const open = async () => {
      const opened = await controller.call("browser_context", { action: "open", browser: "mine" })
      assert.equal(opened.isError, false, text(opened))
      return json(opened)
    }
    try {
      native.context.cookies = async () => [{ domain: "github.com", name: "logged_in", value: "SECRET_VALUE" }]
      const partly = await open()
      assert.match(partly.sessionWarning, /^SESSION_MAY_BE_MISSING: 1 of 2 saved cookies did not load in the copy/)
      assert.match(partly.sessionWarning, /A work account can still be signed in without them\. Open the page before deciding it is signed out/)
      assert.match(partly.note, /GitHub uses whatever account carried in the copied profile \(see sessionWarning/)
      assert.doesNotMatch(JSON.stringify(partly), /SECRET_VALUE|user_session/)
      native.context.cookies = async () => ["user_session", "logged_in"].map((name) => ({ domain: "github.com", name, value: "x" }))
      const whole = await open()
      assert.equal(whole.sessionWarning, undefined)
      assert.match(whole.note, /GitHub uses the account already active in the copied profile;/)
    } finally { await controller.closeAll() }
  })
})

test("mine runs eval as given, and emits owned redacted text JSON and artifacts", async () => {
  const { options, profiles, calls } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  const controller = web.createController({ ...options, authDriver: native.driver })
  const opened = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  try {
    native.page.evaluateHandle = async (script) => ({ script, dispose: async () => {} })
    native.page.evaluate = async (call, [source]) => `ran ${source.script}`
    const ran = await controller.call("browser_command", { contextId: opened.contextId, args: ["eval", "() => document.querySelector('input').value"] })
    assert.equal(ran.isError, false, text(ran))
    assert.equal(json(ran).result, "ran () => document.querySelector('input').value")
    const snapshot = await controller.call("browser_command", { contextId: opened.contextId, args: ["snapshot", "--save"] })
    assert.equal(snapshot.isError, false, text(snapshot))
    assert.ok(text(snapshot).includes("[redacted]"))
    assert.equal(text(snapshot).includes(PASSWORD), false)
    const result = json(snapshot)
    assert.equal("snapshot" in result, false, "the reply carries the text, not the same tree again")
    assert.ok(result.text.includes("[redacted]"))
    assert.ok(JSON.parse(fs.readFileSync(result.artifact, "utf8")).snapshot, "the saved artifact keeps the tree")
    assert.equal(json(await controller.call("browser_command", { contextId: opened.contextId, args: ["tab-list"] })).tabs.length, 1)
    assert.equal(fs.readFileSync(result.artifact, "utf8").includes(PASSWORD), false)
    assert.ok(fs.readFileSync(result.artifact, "utf8").includes("[redacted]"))
    assert.equal(calls().length, 0)
  } finally { await controller.closeAll() }
})

test("authenticated cleanup IO errors do not expose raw error text and retain retry ownership", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const controller = web.createController(options)
  const opened = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  const original = fs.rmSync
  fs.rmSync = () => { throw new Error(PASSWORD) }
  try {
    const result = await controller.call("browser_context", { action: "close", contextId: opened.contextId })
    assert.equal(result.isError, true)
    assert.equal(text(result).includes(PASSWORD), false)
  } finally { fs.rmSync = original; await controller.closeAll() }
})

test("authenticated owner forgery and unowned copies never reach legacy command or cleanup", async () => {
  const { options, profiles, tmp, calls } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const controller = web.createController(options)
  const opened = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  const dir = path.join(tmp, `desk-browser-${opened.contextId}`)
  const ownerFile = path.join(dir, "owner.json")
  const original = fs.readFileSync(ownerFile, "utf8")
  try {
    const other = web.createController(options)
    assert.equal((await other.call("browser_command", { contextId: opened.contextId, args: ["eval", "() => 1"] })).isError, true)
    assert.equal((await other.call("browser_context", { action: "close", contextId: opened.contextId })).isError, true)
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, browser: "fresh", transport: "legacy-cli", profilePolicy: 1 }))
    assert.equal((await controller.call("browser_command", { contextId: opened.contextId, args: ["eval", "() => 1"] })).isError, true)
    assert.equal(calls().length, 0)
  } finally {
    fs.writeFileSync(ownerFile, original)
    await controller.closeAll()
  }
})

// Opens mine twice: what the first call said before anything was read or started, and the browser the second one opened.
async function openToldOnce(extra, { options, profiles, tmp, calls }) {
  const native = fakeDriver()
  const controller = web.createController({ ...options, ...extra, authDriver: native.driver })
  const original = fs.openSync
  let sourceOpens = 0
  fs.openSync = (file, ...args) => {
    if (String(file).startsWith(profiles)) sourceOpens++
    return original(file, ...args)
  }
  try {
    const told = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.equal(told.isError, true)
    assert.equal(told.structuredContent.code, "browser_debugging_on")
    assert.match(text(told), /^Make the same call again to open the browser anyway\. /u)
    assert.equal(sourceOpens, 0, "nothing of the profile is read before the note")
    assert.equal(native.calls.length, 0)
    assert.equal(calls().length, 0)
    assert.deepEqual(fs.readdirSync(tmp), [])
    const opened = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.equal(opened.isError, false, text(opened))
    const read = await controller.call("browser_command", { contextId: json(opened).contextId, args: ["snapshot"] })
    assert.equal(read.isError, false, "one go-ahead lasts for the whole browser: " + text(read))
    return text(told)
  } finally { fs.openSync = original; await controller.closeAll() }
}

test("debugging that can write a signed-in browser to a log is named once before mine opens, never with its value", async () => {
  const fixture = await setup()
  makeProfile(path.join(fixture.profiles, "edge"))
  const env = fixture.options.env
  const shipped = ["-e", OLD_WEB_LAUNCHER]
  const flags = (execArgv, inspectorActive = false) => ({ runtimeStateReader: () => ({ execArgv, inspectorActive }) })
  for (const [extra, named] of [
    [{ env: { ...env, NODE_OPTIONS: "--require SECRET_VALUE.js" } }, "NODE_OPTIONS"],
    [{ env: { ...env, DEBUG: "SECRET_VALUE", DEBUG_FILE: "SECRET_VALUE" } }, "DEBUG, DEBUG_FILE"],
    [{ env: { ...env, PWDEBUG: "1" } }, "PWDEBUG"],
    [{ env: { ...env, npm_config_pwdebug: "inspect" } }, "npm_config_pwdebug"],
    [{ env: { ...env, npm_package_config_pwdebug: "1" } }, "npm_package_config_pwdebug"],
    [flags(["--require", "SECRET_VALUE.js"]), "--require"],
    [flags(["--import=SECRET_VALUE.mjs"]), "--import"],
    [flags([], true), "an attached Node inspector"],
    [flags(["-e", shipped[1] + ";SECRET_VALUE"]), "-e"],
    [flags(["--no-warnings", ...shipped]), "--no-warnings, -e"],
  ]) {
    const told = await openToldOnce(extra, fixture)
    assert.ok(told.includes(`Desk is running with ${named}, which can write pages and cookies to a log or a debugger.`), told)
    assert.equal(told.includes("SECRET_VALUE"), false)
  }
})

test("this process's own options count, even when the supplied environment is clean", async () => {
  const fixture = await setup()
  makeProfile(path.join(fixture.profiles, "edge"))
  process.env.NODE_OPTIONS = inheritedNodeOptions || "--require fake-unqualified-preload.cjs"
  assert.match(await openToldOnce({}, fixture), /running with NODE_OPTIONS,/u)
})

test("mine opens without a note under Desk's own launcher, test flags and debugging that is switched off", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const shipped = ["-e", OLD_WEB_LAUNCHER]
  for (const [execArgv, PWDEBUG] of [[shipped, ""], [["--test", "--test-name-pattern=synthetic"], "0"], [[], "false"]]) {
    const controller = web.createController({ ...options, env: { ...options.env, PWDEBUG }, runtimeStateReader: () => ({ execArgv, inspectorActive: false }) })
    const opened = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.equal(opened.isError, false, text(opened))
    await controller.closeAll()
  }
})

test("a HOME without a keychain folder and debugging are told together, so one more call opens mine", async () => {
  const { root, options, profiles } = await setup({ platform: "darwin" })
  makeProfile(path.join(profiles, "edge"))
  const controller = web.createController({ ...options, env: { ...options.env, HOME: path.join(root, "app-home"), DEBUG: "1" }, authDriver: fakeDriver().driver })
  try {
    const told = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.match(text(told), /keychain folder.*running with DEBUG,/u)
    const opened = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.equal(opened.isError, false, text(opened))
  } finally { await controller.closeAll() }
})

test("a browser driver that cannot open a copied profile says so", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  for (const driver of [{}, { chromium: {} }]) {
    const result = await web.createController({ ...options, authDriver: driver }).call("browser_context", { action: "open", browser: "mine" })
    assert.match(text(result), /AUTH_DRIVER_REFUSED/u)
    assert.equal(result.structuredContent.code, "auth_driver_refused")
  }
})

test("the default runtime reader reports actual process settings without changing flags", async () => {
  const { options } = await setup()
  const controller = web.createController({ ...options, runtimeStateReader: undefined })
  assert.deepEqual(controller.settings.runtimeStateReader(), {
    execArgv: process.execArgv,
    inspectorActive: Boolean(require("node:inspector").url()),
  })
})

test("managed native package loading uses only an owned synthetic versioned module", async () => {
  const { options, profiles, installDir } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const moduleDir = path.join(installDir, "node_modules", "playwright-core")
  fs.writeFileSync(path.join(moduleDir, "package.json"), JSON.stringify({ version: web.PLAYWRIGHT_VERSION, main: "index.cjs" }))
  fs.writeFileSync(path.join(moduleDir, "index.cjs"), `
    module.exports = { chromium: { launchPersistentContext: async () => ({
      pages: () => [], on: () => {}, close: async () => {}
    }) } }
  `)
  const controller = web.createController({ ...options, authDriver: undefined })
  try {
    const result = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.equal(result.isError, false, text(result))
  } finally { await controller.closeAll() }
})

test("Local State destination and descriptor-close failures refuse an authenticated copy", async () => {
  const { root } = await setup()
  const source = path.join(root, "source")
  makeProfile(source)
  const originalWrite = fs.writeFileSync
  fs.writeFileSync = (file, ...args) => {
    if (String(file) === path.join(root, "dest-write", "Local State")) throw new Error(PASSWORD)
    return originalWrite(file, ...args)
  }
  try { assert.throws(() => web.copyProfile(source, path.join(root, "dest-write")), /COPY_DESTINATION_FAILED/u) }
  finally { fs.writeFileSync = originalWrite }
  const originalClose = fs.closeSync
  for (const readable of [true, false]) {
    const originalRead = fs.readFileSync
    fs.closeSync = fd => { originalClose(fd); throw new Error(PASSWORD) }
    if (!readable) fs.readFileSync = () => { throw new Error(PASSWORD) }
    try { assert.throws(() => web.copyProfile(source, path.join(root, `dest-close-${readable}`)), /COPY_SOURCE_POLICY/u) }
    finally { fs.closeSync = originalClose; fs.readFileSync = originalRead }
  }
})

test("an unqualified Network source directory refuses instead of returning a partial copy", async () => {
  const { root } = await setup()
  const source = path.join(root, "source")
  makeProfile(source)
  const network = path.join(source, "Profile 1", "Network")
  const original = fs.lstatSync
  fs.lstatSync = (file, ...args) => {
    const stat = original(file, ...args)
    return String(file) === network ? { isDirectory: () => false } : stat
  }
  try { assert.throws(() => web.copyProfile(source, path.join(root, "dest")), /COPY_SOURCE_POLICY/u) }
  finally { fs.lstatSync = original }
})

test("owned legacy metadata cannot grant authenticated cleanup authority or erase stale copies", async () => {
  const { options, tmp } = await setup()
  const controller = web.createController(options)
  const opened = json(await controller.call("browser_context", { action: "open" }))
  const ownerFile = path.join(tmp, `desk-browser-${opened.contextId}`, "owner.json")
  const original = fs.readFileSync(ownerFile, "utf8")
  fs.writeFileSync(ownerFile, JSON.stringify({ browser: "mine", profilePolicy: 2, transport: "auth-api", pid: process.pid }))
  try {
    assert.equal((await controller.call("browser_context", { action: "close", contextId: opened.contextId })).isError, true)
  } finally { fs.writeFileSync(ownerFile, original); await controller.closeAll() }
  const missingTmp = path.join(tmp, "absent")
  assert.equal(await web.createController({ ...options, tmpDir: missingTmp }).sweep(), undefined)
})

test("opaque non-object failures are reported without exception coercion", async () => {
  const { options } = await setup()
  for (const error of ["fake-native-text", { message: PASSWORD, code: "AUTH_SNAPSHOT_INVALIDATED", authCode: "AUTH_SNAPSHOT_INVALIDATED", plain: true }]) {
    const result = await web.createController({ ...options, exists: () => { throw error } })
      .call("browser_context", { action: "open" })
    assert.equal(result.isError, true)
    assert.deepEqual(result.structuredContent, { code: "browser_internal_failure" })
    assert.equal(text(result), "Call the browser tool again: Desk's browser hit an unexpected problem: BROWSER_INTERNAL_FAILURE.")
  }
})

test("owned native failures expose the primary wire code without losing cleanup guidance", async () => {
  const { options } = await setup()
  for (const code of ["AUTH_SNAPSHOT_INVALIDATED", "AUTH_SNAPSHOT_INVALIDATED; retained cleanup uncertainty: AUTH_CLOSE_FAILED"]) {
    const error = auth.fail(code)
    const result = await web.createController({ ...options, exists: () => { throw error } })
      .call("browser_context", { action: "open" })
    assert.equal(result.isError, true)
    assert.deepEqual(result.structuredContent, { code: "auth_snapshot_invalidated" })
    assert.equal(text(result), error.message)
  }
})

test("process-table commands and parsing are qualified through an owned fake exec callback", async () => {
  const childProcess = require("node:child_process")
  const original = childProcess.execFile
  const calls = []
  let ended = 0
  let fail = false
  childProcess.execFile = (file, args, options, callback) => {
    calls.push({ file, args, options })
    queueMicrotask(() => callback(fail ? new Error(PASSWORD) : null, "42420001 1 2026-01-01\ninvalid\n42420002 42420001 2026-01-02\r\n"))
    return { stdin: { end() { ended++ } } }
  }
  try {
    for (const [platform, env] of [["linux", {}], ["win32", {}], ["win32", { windir: "C:\\Synthetic" }], ["win32", { SystemRoot: "C:\\Owned" }]]) {
      assert.deepEqual(await web.readProcessTable(platform, env), [
        { pid: 42420001, ppid: 1, start: "2026-01-01" },
        { pid: 42420002, ppid: 42420001, start: "2026-01-02" },
      ])
    }
    fail = true
    assert.equal(await web.readProcessTable("linux", {}), null)
    assert.equal(calls[0].file, "ps")
    assert.equal(calls[1].file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
    assert.ok(calls[2].file.startsWith("C:\\Synthetic\\"))
    assert.ok(calls[3].file.startsWith("C:\\Owned\\"))
    assert.equal(ended, 5)
    assert.ok(calls.every(call => call.options.windowsHide === true))
    fail = false
    const { options } = await setup()
    const controller = web.createController({ ...options, processTable: undefined })
    assert.equal((await controller.settings.processTable()).length, 2)
    assert.equal(ended, 6)
  } finally { childProcess.execFile = original }
})

test("printed synthetic process identities are recorded without a daemon or host enumeration", async () => {
  for (const table of [null, [], [{ pid: 42420001, ppid: 1, start: "2026-01-01" }]]) {
    const { options, cliDir, tmp } = await setup()
    const cli = path.join(cliDir, "cli.js")
    fs.appendFileSync(cli, '\nif (verb === "open") process.stdout.write("### Browser desk opened with pid 42420001.\\n")\n')
    const controller = web.createController({ ...options, processTable: async () => table })
    try {
      const opened = json(await controller.call("browser_context", { action: "open" }))
      const file = path.join(tmp, `desk-browser-${opened.contextId}`, "owner.json")
      const owner = JSON.parse(fs.readFileSync(file, "utf8"))
      assert.deepEqual(owner.processes, table?.length ? [{ pid: 42420001, start: "2026-01-01" }] : undefined)
      owner.processes = []
      fs.writeFileSync(file, JSON.stringify(owner))
    } finally { await controller.closeAll() }
  }
})

test("legacy cleanup uses only qualified synthetic process rows and an owned fake signal function", async () => {
  const originalKill = process.kill
  const originalNow = Date.now
  const row = { pid: 42420001, ppid: 1, start: "2026-01-01" }
  const signals = []
  process.kill = (pid, signal) => {
    assert.equal(pid, row.pid)
    assert.ok(signal === "SIGTERM" || signal === "SIGKILL")
    signals.push([pid, signal])
    throw new Error(PASSWORD)
  }
  try {
    for (const mode of ["unreadable", "gone", "exits", "stays"]) {
      const { options, tmp } = await setup()
      let reads = 0
      let clock = 0
      const controller = web.createController({ ...options, exitWaitMs: 1,
        processTable: async () => {
          reads++
          if (mode === "stays") clock += 2
          return mode === "unreadable" ? null : mode === "gone" || (mode === "exits" && reads > 1) ? [] : [row]
        } })
      const opened = json(await controller.call("browser_context", { action: "open" }))
      const file = path.join(tmp, `desk-browser-${opened.contextId}`, "owner.json")
      const owner = JSON.parse(fs.readFileSync(file, "utf8"))
      owner.processes = [{ pid: row.pid, start: row.start }]
      fs.writeFileSync(file, JSON.stringify(owner))
      let result
      Date.now = () => clock
      try { result = await controller.call("browser_context", { action: "close", contextId: opened.contextId }) }
      finally { Date.now = originalNow }
      assert.equal(result.isError, false, text(result))
      assert.equal(fs.existsSync(path.dirname(file)), false)
    }
    // A browser that will not exit is asked to stop first (it then removes its own code-sign clone) and killed only if it stays.
    assert.deepEqual(signals, [[row.pid, "SIGTERM"], [row.pid, "SIGKILL"]])
  } finally { process.kill = originalKill; Date.now = originalNow }
})

for (const firstReadMs of [0, 100]) {
test(`a close answers within its own budget when the process table never answers (#763, first read at ${firstReadMs} ms)`, async () => {
  const childProcess = require("node:child_process")
  const originalExec = childProcess.execFile
  const originalKill = process.kill
  const originalNow = Date.now
  const row = { pid: 42420002, ppid: 1, start: "2026-01-01" }
  const signals = []
  process.kill = (pid, signal) => { signals.push([pid, signal]) }
  try {
    const { options, tmp } = await setup()
    let reads = 0
    // The first read lists the browser; every later read hangs, as a PowerShell process table on a starved Windows runner can.
    const controller = web.createController({ ...options, exitWaitMs: 100, closeMs: 400, recordMs: 400,
      processTable: () => (reads++ === 0 ? Promise.resolve([row]) : new Promise(() => {})) })
    const opened = json(await controller.call("browser_context", { action: "open" }))
    const file = path.join(tmp, `desk-browser-${opened.contextId}`, "owner.json")
    const owner = JSON.parse(fs.readFileSync(file, "utf8"))
    owner.processes = [{ pid: row.pid, start: row.start }]
    fs.writeFileSync(file, JSON.stringify(owner))
    reads = 0
    let clock = 0
    childProcess.execFile = (file, args, options, callback) => {
      assert.equal(args.at(-1), "close")
      queueMicrotask(() => callback(null, "", ""))
      return { kill() { assert.fail("the synthetic close must not time out") } }
    }
    controller.settings.processTable = () => {
      // Expiring the initial exit wait permits SIGTERM; hanging while it is still active goes straight to SIGKILL.
      clock = reads === 0 ? firstReadMs : 250
      return reads++ === 0 ? Promise.resolve([row]) : new Promise(() => {})
    }
    Date.now = () => clock
    const started = originalNow()
    const result = await controller.call("browser_context", { action: "close", contextId: opened.contextId })
    assert.equal(result.isError, false, text(result))
    assert.ok(originalNow() - started < 2000, `close took ${originalNow() - started} ms`)
    assert.equal(reads, 2, "the second process-table read hangs")
    assert.equal(fs.existsSync(path.dirname(file)), false)
    assert.deepEqual(signals, [
      ...(firstReadMs === 100 ? [[row.pid, "SIGTERM"]] : []),
      [row.pid, "SIGKILL"],
    ])
  } finally {
    childProcess.execFile = originalExec
    process.kill = originalKill
    Date.now = originalNow
  }
})
}

test("an open answers within its record budget when the process table never answers (#763)", async () => {
  const { options } = await setup()
  const controller = web.createController({ ...options, recordMs: 300, processTable: () => new Promise(() => {}) })
  const started = Date.now()
  const opened = await controller.call("browser_context", { action: "open" })
  assert.equal(opened.isError, false, text(opened))
  assert.ok(Date.now() - started < 3000, `open took ${Date.now() - started} ms`)
  await controller.closeAll()
  const failing = web.createController({ ...options, processTable: () => Promise.reject(new Error("table failed")) })
  const reopened = json(await failing.call("browser_context", { action: "open" }))
  const file = path.join(options.tmpDir, `desk-browser-${reopened.contextId}`, "owner.json")
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), processes: [{ pid: 42420003, start: "2026-01-01" }] }))
  const closed = await failing.call("browser_context", { action: "close", contextId: reopened.contextId })
  assert.equal(closed.isError, false, text(closed))
  const spent = web.createController({ ...options, closeMs: 1, processTable: () => Promise.resolve([]) })
  const late = json(await spent.call("browser_context", { action: "open" }))
  const lateFile = path.join(options.tmpDir, `desk-browser-${late.contextId}`, "owner.json")
  fs.writeFileSync(lateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(lateFile, "utf8")), processes: [{ pid: 42420004, start: "2026-01-01" }] }))
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal((await spent.call("browser_context", { action: "close", contextId: late.contextId })).isError, false)
})

test("startup keeps a fresh context whose own process is still alive", async () => {
  const { options, tmp } = await setup()
  const dir = path.join(tmp, "desk-browser-11111111-1111-4111-8111-111111111111")
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ browser: "fresh", pid: process.pid }))
  const controller = web.createController(options)
  await controller.sweep()
  assert.equal(fs.existsSync(dir), true)
})

test("a partial destination write fails the authenticated copy before native launch", async () => {
  const { options, profiles, tmp } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  const controller = web.createController({ ...options, authDriver: native.driver })
  const original = fs.writeFileSync
  fs.writeFileSync = (file, ...args) => {
    if (String(file).includes("desk-browser-") && String(file).endsWith(path.join("Profile 1", "Preferences"))) {
      original(file, PASSWORD)
      throw new Error(PASSWORD)
    }
    return original(file, ...args)
  }
  try {
    const result = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.equal(result.isError, true)
    assert.equal(text(result).includes(PASSWORD), false)
    assert.equal(native.calls.length, 0)
    assert.deepEqual(fs.readdirSync(tmp), [])
  } finally { fs.writeFileSync = original; await controller.closeAll() }
})

test("debugging that comes on during or after an open is told once at the next command, before the page is read", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  for (const when of ["launch", "later"]) {
    const native = fakeDriver()
    let active = false
    const launch = native.driver.chromium.launchPersistentContext
    native.driver.chromium.launchPersistentContext = async (...args) => {
      const context = await launch(...args)
      active = when === "launch"
      return context
    }
    const controller = web.createController({ ...options, authDriver: native.driver, runtimeStateReader: () => ({ execArgv: [], inspectorActive: active }) })
    try {
      const opened = await controller.call("browser_context", { action: "open", browser: "mine" })
      assert.equal(opened.isError, false, text(opened))
      active = true
      const before = native.calls.length
      const snapshot = () => controller.call("browser_command", { contextId: json(opened).contextId, args: ["snapshot"] })
      const told = await snapshot()
      assert.equal(told.structuredContent.code, "browser_debugging_on")
      assert.match(text(told), /^Run the same command again to go ahead\. .*an attached Node inspector/u)
      assert.equal(native.calls.length, before, "the note comes before the page is read")
      assert.equal((await snapshot()).isError, false)
      assert.equal((await snapshot()).isError, false)
    } finally { await controller.closeAll() }
    assert.ok(native.calls.some((call) => call[0] === "context.close"))
  }
})

test("launcher never trusts native plain/message prefixes or reads their getters", async () => {
  const { options, profiles, tmp } = await setup()
  makeProfile(path.join(profiles, "edge"))
  let reads = 0
  const getter = () => { reads++; throw new Error(PASSWORD) }
  for (const error of [
    { plain: true, message: "AUTH_NATIVE: " + PASSWORD },
    Object.defineProperty({}, "plain", { get: getter }),
    Object.defineProperty({ plain: true }, "message", { get: getter }),
    new Proxy({}, { get: getter }),
  ]) {
    const native = fakeDriver({ launchError: error })
    const controller = web.createController({ ...options, authDriver: native.driver })
    try {
      const result = await controller.call("browser_context", { action: "open", browser: "mine" })
      assert.equal(result.isError, true)
      assert.equal(text(result).includes(PASSWORD), false)
      assert.match(text(result), /AUTH_OPEN_FAILED/u)
      assert.deepEqual(fs.readdirSync(tmp), [])
    } finally { await controller.closeAll() }
  }
  assert.equal(reads, 0)
})

test("unbranded outer errors are formatted without arbitrary message-property reads", async () => {
  const { options } = await setup()
  let reads = 0
  const error = Object.defineProperty({}, "message", { get() { reads++; throw new Error(PASSWORD) } })
  const controller = web.createController({ ...options, exists: () => { throw error } })
  const result = await controller.call("browser_context", { action: "open" })
  assert.equal(result.isError, true)
  assert.equal(text(result).includes(PASSWORD), false)
  assert.equal(reads, 0)
})

test("failed authenticated open cleanup preserves the original safe refusal", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver({ closeError: new Error(PASSWORD) })
  native.context.pages = () => { throw new Error(PASSWORD) }
  const controller = web.createController({ ...options, authDriver: native.driver })
  try {
    const result = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.equal(result.isError, true)
    assert.match(text(result), /AUTH_OPEN_FAILED/u)
    assert.match(text(result), /AUTH_CLEANUP_FAILED/u)
    assert.equal(text(result).includes(PASSWORD), false)
    assert.equal(Object.keys(controller.settings.contexts).length, 1, "failed cleanup remains owned")
  } finally {
    native.context.close = async () => {}
    await controller.closeAll()
  }
})

test("startup retains stale authenticated copies without native CLI attachment or scrubbing", async () => {
  const { options, tmp, calls } = await setup()
  const dead = spawnSync(process.execPath, ["-e", ""]).pid
  const dir = path.join(tmp, "desk-browser-66666666-6666-4666-8666-666666666666")
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ pid: dead, browser: "mine", transport: "auth-api", profilePolicy: 2 }))
  fs.writeFileSync(path.join(dir, "config.json"), "{}")
  fs.writeFileSync(path.join(dir, "fake-retained-file"), "synthetic-retained-data")
  await web.createController(options).sweep()
  assert.equal(fs.readFileSync(path.join(dir, "fake-retained-file"), "utf8"), "synthetic-retained-data")
  assert.equal(calls().length, 0)
})

test("Linux keeps the launch guard in one PATH entry, even with no inherited PATH", { skip: process.platform !== "linux" }, async (t) => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  delete options.env.PATH
  const native = fakeDriver()
  const controller = web.createController({ ...options, authDriver: native.driver })
  t.after(() => controller.closeAll())
  const open = () => controller.call("browser_context", { action: "open", browser: "mine" })
  const bin = path.join(path.dirname(webFile), "web-linux")
  const { contextId } = json(await open())
  const launch = native.calls.find(([name]) => name === "launchPersistentContext")
  assert.deepEqual(launch[2].env.PATH.split(path.delimiter), [bin], "no empty entry to search the working directory")
  assert.equal(options.env.PATH, undefined, "Desk's own environment stays untouched")
  await controller.call("browser_context", { action: "close", contextId })

  const join = path.join
  t.mock.method(require("node:path"), "join", (...args) => {
    const result = join(...args)
    return result === bin ? bin + ":other" : result
  })
  const refused = await open()
  assert.equal(refused.isError, true)
  assert.match(text(refused), /folder without a colon/u)
  assert.equal(native.calls.filter(([name]) => name === "launchPersistentContext").length, 1)
})

test("Linux refuses to start without its app launch guard rather than silently losing input", { skip: process.platform !== "linux" }, async (t) => {
  const { options, tmp, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const helper = path.join(path.dirname(webFile), "web-linux", "xdg-settings")
  const { accessSync, lstatSync } = fs
  const controller = web.createController(options)
  t.after(() => controller.closeAll())
  for (const problem of ["not executable", "directory"]) {
    await t.test(problem, async (t) => {
      // A readable, searchable directory passes access(R_OK | X_OK) but is skipped during a PATH search.
      t.mock.method(fs, "lstatSync", (file, ...args) => lstatSync(file === helper && problem === "directory" ? tmp : file, ...args))
      t.mock.method(fs, "accessSync", (file, mode) => {
        if (file === helper && problem === "not executable") throw new Error(problem)
        return accessSync(file === helper ? tmp : file, mode)
      })
      for (const browser of ["fresh", "mine"]) {
        const reply = await controller.call("browser_context", { action: "open", browser })
        assert.equal(reply.isError, true)
        assert.match(text(reply), /Reinstall Desk.*Linux helper/u)
        assert.deepEqual(fs.readdirSync(tmp), [])
      }
    })
  }
})

test("fresh opens in a private folder, runs page commands and deletes the folder on close", async () => {
  const { options, tmp, calls, state } = await setup()
  const controller = web.createController(options)
  const opened = await controller.call("browser_context", { action: "open" })
  assert.equal(opened.isError, false, text(opened))
  const { contextId, browser, app, files } = json(opened)
  assert.equal(browser, "fresh")
  assert.equal(app, "Microsoft Edge")
  const dir = path.join(tmp, `desk-browser-${contextId}`)
  assert.equal(files, path.join(dir, "files"))
  assert.equal(fs.statSync(files).isDirectory(), true)
  if (!NO_POSIX_MODES) assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  const config = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"))
  assert.equal(config.browser.launchOptions.headless, true)
  assert.equal(config.browser.launchOptions.channel, "msedge")
  assert.equal(config.browser.launchOptions.ignoreDefaultArgs, undefined)
  assert.ok(config.browser.launchOptions.args.includes("--mute-audio"), "a page an agent opens never makes a sound")
  assert.equal(config.browser.userDataDir, path.join(dir, "profile"))
  assert.equal(config.outputDir, files)
  assert.equal(fs.existsSync(path.join(state, "output")), false, "nothing is written outside the private folder")

  const snapshot = await controller.call("browser_command", { contextId, args: ["snapshot"] })
  assert.deepEqual([snapshot.isError, text(snapshot)], [false, "- generic [ref=e1]"])
  const literal = await controller.call("browser_command", { contextId, args: ["fill", "e1", "--", "--config"] })
  assert.equal(literal.isError, false)

  const closed = await controller.call("browser_context", { action: "close", contextId })
  assert.deepEqual(json(closed), { contextId, closed: true })
  assert.equal(fs.existsSync(dir), false)
  assert.deepEqual(calls().map((call) => call.args.slice(1)), [["open", "--config=config.json"], ["snapshot"], ["fill", "e1", "--", "--config"], ["close"]])
  assert.ok(calls().every((call) => call.args[0] === "--session=desk" && path.basename(call.cwd) === `desk-browser-${contextId}`))

  const after = await controller.call("browser_command", { contextId, args: ["snapshot"] })
  assert.equal(after.isError, true)
  assert.match(text(after), /no open browser with that contextId/u)
})

test("a fresh browser's screenshot is copied to the evidence folder, which close leaves alone", async () => {
  const { options, state } = await setup()
  const controller = web.createController(options)
  const opened = json(await controller.call("browser_context", { action: "open" }))
  assert.equal(opened.evidence.startsWith(path.join(state, "evidence")), true)
  assert.match(opened.note, /screenshot is also copied to the evidence folder, which stays after close/u)
  const reply = text(await controller.call("browser_command", { contextId: opened.contextId, args: ["screenshot"] }))
  const kept = /Kept after browser_context close: (.+)$/mu.exec(reply)[1]
  assert.equal(path.dirname(kept), opened.evidence)
  assert.equal(fs.readFileSync(kept, "utf8"), "PNG")
  assert.equal((await controller.call("browser_command", { contextId: opened.contextId, args: ["snapshot"] })).content[0].text.includes("Kept after"), false)
  await controller.call("browser_context", { action: "close", contextId: opened.contextId })
  assert.equal(fs.existsSync(opened.files), false)
  assert.equal(fs.readFileSync(kept, "utf8"), "PNG", "the picture outlives the context")
})

test("a fresh browser takes mine's --full for a whole-page screenshot", async () => {
  const { options, calls } = await setup()
  const controller = web.createController(options)
  const opened = json(await controller.call("browser_context", { action: "open" }))
  await controller.call("browser_command", { contextId: opened.contextId, args: ["screenshot", "--full"] })
  assert.deepEqual(calls().at(-1).args.slice(1), ["screenshot", "--full-page"])
  await controller.call("browser_context", { action: "close", contextId: opened.contextId })
})

test("a fresh screenshot that wrote no picture claims nothing was kept", async () => {
  const { options } = await setup({ mode: "no-picture" })
  const controller = web.createController(options)
  const opened = json(await controller.call("browser_context", { action: "open" }))
  assert.doesNotMatch(text(await controller.call("browser_command", { contextId: opened.contextId, args: ["screenshot"] })), /Kept after/u)
  await controller.call("browser_context", { action: "close", contextId: opened.contextId })
})

test("mine opens with an evidence folder its screenshots go to, and a later start removes only old evidence folders", async () => {
  const { options, state, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const evidence = path.join(state, "evidence")
  const old = path.join(evidence, "2026-01-01T00-00-00-000Z-1")
  const recent = path.join(evidence, "2026-11-12T00-00-00-000Z-2")
  const other = path.join(evidence, "not-ours")
  for (const folder of [old, recent, other]) fs.mkdirSync(folder, { recursive: true })
  const longAgo = new Date(Date.now() - 30 * 86400000)
  fs.utimesSync(old, longAgo, longAgo)
  fs.utimesSync(other, longAgo, longAgo)
  const controller = web.createController(options)
  await controller.sweep()
  assert.deepEqual([old, recent, other].map((folder) => fs.existsSync(folder)), [false, true, true])
  const opened = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  assert.equal(path.dirname(opened.evidence), evidence)
  assert.match(opened.note, /Screenshots are saved in the evidence folder, which stays after close\./u)
  await controller.call("browser_context", { action: "close", contextId: opened.contextId })
})

test("mine opens a private copy of the person's profile and deletes it on close", async () => {
  const { options, tmp, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const controller = web.createController(options)
  const opened = await controller.call("browser_context", { action: "open", browser: "mine" })
  assert.equal(opened.isError, false, text(opened))
  const { contextId } = json(opened)
  const dir = path.join(tmp, `desk-browser-${contextId}`)
  assert.equal(fs.readFileSync(path.join(dir, "profile", "Profile 1", "Network", "Cookies"), "utf8"), "cookies")
  assert.equal(fs.existsSync(path.join(dir, "profile", "Profile 1", "Sessions")), false)
  const launch = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).browser.launchOptions
  assert.deepEqual(launch.ignoreDefaultArgs, ["--use-mock-keychain", "--password-store=basic"])
  assert.ok(launch.args.includes("--profile-directory=Profile 1"))
  assert.ok(launch.args.includes("--disable-sync"))
  assert.ok(launch.args.includes("--mute-audio"), "the authenticated launch path is muted too")
  assert.equal(fs.existsSync(path.join(profiles, "edge", "Profile 1", "Cache")), true, "the source profile is untouched")
  await controller.call("browser_context", { action: "close", contextId })
  assert.equal(fs.existsSync(dir), false)
})

test("commands refuse generated contexts without the password-store exclusion policy and leave them untouched", async () => {
  const { options, tmp, profiles, calls } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const controller = web.createController(options)
  const { contextId } = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  const dir = path.join(tmp, `desk-browser-${contextId}`)
  const ownerFile = path.join(dir, "owner.json")
  const originalOwner = fs.readFileSync(ownerFile, "utf8")
  const before = calls().length
  const owner = JSON.parse(originalOwner)
  delete owner.profilePolicy
  fs.writeFileSync(ownerFile, JSON.stringify(owner))
  const oldStore = path.join(dir, "profile", "Profile 1", "Login Data")
  fs.writeFileSync(oldStore, "synthetic-old-store")
  for (const metadata of [JSON.stringify(owner), "{", JSON.stringify({ ...owner, profilePolicy: 999 })]) {
    fs.writeFileSync(ownerFile, metadata)
    const result = await controller.call("browser_command", { contextId, args: ["snapshot"] })
    assert.equal(result.isError, true)
    assert.match(text(result), /password-store exclusion policy/u)
    assert.equal(fs.readFileSync(ownerFile, "utf8"), metadata, "no metadata migration")
    assert.equal(fs.readFileSync(oldStore, "utf8"), "synthetic-old-store", "no old-profile scrubbing")
  }
  assert.equal(calls().length, before, "no page command reaches the old context")
  fs.writeFileSync(ownerFile, originalOwner)
  assert.equal((await controller.call("browser_command", { contextId, args: ["snapshot"] })).isError, false)
  await controller.closeAll()
})

test("mine refuses unreadable essential cookies and may omit a nonessential locked file", async () => {
  const { options, profiles, tmp } = await setup()
  makeProfile(path.join(profiles, "edge"))
  makeProfile(path.join(profiles, "chrome"))
  fs.writeFileSync(path.join(profiles, "edge", "Profile 1", "Preferences.lock"), "x")
  const original = fs.openSync
  let locked = /(?:Cookies|Preferences\.lock)$/u
  fs.openSync = (from, ...rest) => {
    if (locked.test(from)) {
      const code = /Cookies$/u.test(from) ? "EIO" : "EBUSY"
      throw Object.assign(new Error(`${code}: unreadable or locked`), { code })
    }
    return original(from, ...rest)
  }
  try {
    const edge = web.createController(options)
    const refused = await edge.call("browser_context", { action: "open", browser: "mine" })
    assert.equal(refused.isError, true)
    assert.match(text(refused), /COPY_SOURCE_POLICY/u)
    assert.deepEqual(fs.readdirSync(tmp), [])

    locked = /Preferences\.lock$/u
    const other = web.createController(options)
    const unlocked = json(await other.call("browser_context", { action: "open", browser: "mine" }))
    assert.equal(unlocked.signIns, undefined)
    const profile = path.join(tmp, `desk-browser-${unlocked.contextId}`, "profile", "Profile 1")
    assert.equal(fs.existsSync(path.join(profile, "Preferences.lock")), false)
    assert.equal(fs.readFileSync(path.join(profile, "Network", "Cookies"), "utf8"), "cookies")
    await other.closeAll()
  } finally {
    fs.openSync = original
  }
  for (const name of fs.readdirSync(tmp)) removeTreeSync(path.join(tmp, name))
})

test("mine passes an operating-system read block through as COPY_SOURCE_PERMISSION", async () => {
  const { options, profiles, tmp } = await setup()
  makeProfile(path.join(profiles, "edge"))
  makeProfile(path.join(profiles, "chrome"))
  const original = fs.openSync
  fs.openSync = (file, ...args) => {
    if (/Local State$/u.test(String(file))) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
    return original(file, ...args)
  }
  try {
    const controller = web.createController(options)
    const refused = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.equal(refused.isError, true)
    assert.match(text(refused), /COPY_SOURCE_PERMISSION: The operating system blocked reading your (?:Microsoft Edge|Google Chrome) profile/u)
    assert.doesNotMatch(text(refused), /AUTH_OPEN_FAILED|COPY_SOURCE_POLICY/u)
    assert.deepEqual(fs.readdirSync(tmp), [])
    await controller.closeAll()
  } finally { fs.openSync = original }
})

test("mine reports source access refusals without identity fallback, data leakage or partial contexts", async () => {
  const cases = [
    ["statSync", "Local State", "EPERM"],
    ["lstatSync", "Local State", "EACCES"],
    ["lstatSync", "Profile 1", "EPERM"],
    ["lstatSync", "Profile 1/Network", "EACCES"],
    ["readdirSync", "Profile 1/Network", "EPERM"],
    ["openSync", "Profile 1/Network/Cookies", "EACCES"],
  ]
  for (const [method, relative, code] of cases) {
    const { options, profiles, tmp, calls } = await setup()
    const source = path.join(profiles, "edge")
    makeProfile(source)
    makeProfile(path.join(profiles, "chrome"))
    const target = path.join(source, relative)
    const native = fakeDriver()
    const controller = web.createController({
      ...options, authDriver: native.driver,
      exists: file => onlyEdge(file) || /(?:chrome(?:\.exe)?|Google Chrome)$/u.test(file),
    })
    const original = fs[method]
    fs[method] = (file, ...args) => {
      if (String(file) === target) throw Object.assign(new Error(`${code}: ${target} ${PASSWORD}`), { code })
      return original(file, ...args)
    }
    try {
      const refused = await controller.call("browser_context", { action: "open", browser: "mine" })
      assert.equal(refused.isError, true, `${method}: ${relative}`)
      assert.match(text(refused), /^COPY_SOURCE_PERMISSION:/u)
      assert.doesNotMatch(text(refused), /AUTH_OPEN_FAILED|COPY_SOURCE_POLICY/u)
      assert.equal(text(refused).includes(source), false)
      assert.equal(text(refused).includes(PASSWORD), false)
      assert.deepEqual(native.calls, [], "no native browser launched")
      assert.deepEqual(calls(), [], "no CLI fallback")
      assert.deepEqual(fs.readdirSync(tmp), [], "partial copy removed")
      assert.deepEqual(Object.keys(controller.settings.contexts), [], "no retained context")
    } finally {
      fs[method] = original
      await controller.closeAll()
    }
  }
})

test("mine skips a profile whose Local State is not a file, rather than treating it as denied access", async () => {
  const { options, profiles, tmp } = await setup()
  makeProfile(path.join(profiles, "edge"))
  makeProfile(path.join(profiles, "chrome"))
  const state = path.join(profiles, "edge", "Local State")
  fs.unlinkSync(state)
  fs.mkdirSync(state)
  const controller = web.createController({
    ...options,
    exists: file => onlyEdge(file) || /(?:chrome(?:\.exe)?|Google Chrome)$/u.test(file),
  })
  try {
    const opened = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.equal(opened.isError, false, text(opened))
    assert.equal(json(opened).app, "Google Chrome")
    assert.equal(fs.statSync(state).isDirectory(), true, "source left untouched")
  } finally { await controller.closeAll() }
  assert.deepEqual(fs.readdirSync(tmp), [])
})

test("source descriptor access refusals close the descriptor and erase bytes read before refusal", async () => {
  for (const method of ["readFileSync", "fstatSync", "lstatSync"]) {
    const { root } = await setup()
    const source = path.join(root, "source")
    makeProfile(source)
    const original = fs[method]
    const originalRead = fs.readFileSync
    const originalOpen = fs.openSync
    let fd
    let bytes
    let checks = 0
    fs.openSync = (...args) => { fd = originalOpen(...args); return fd }
    fs.readFileSync = (...args) => { bytes = originalRead(...args); return bytes }
    const read = fs.readFileSync
    fs[method] = (...args) => {
      checks++
      if (checks === { readFileSync: 1, fstatSync: 2, lstatSync: 3 }[method]) {
        throw Object.assign(new Error(`${source} ${PASSWORD}`), { code: "EACCES" })
      }
      return method === "readFileSync" ? read(...args) : original(...args)
    }
    try {
      const dest = path.join(root, "dest")
      assert.throws(() => web.copyProfile(source, dest), /^Error: COPY_SOURCE_PERMISSION:/u)
      assert.equal(fs.existsSync(dest), false)
      if (bytes) assert.ok(bytes.every(value => value === 0), "admitted bytes erased")
      assert.throws(() => fs.fstatSync(fd), { code: "EBADF" })
    } finally {
      fs[method] = original
      fs.openSync = originalOpen
      fs.readFileSync = originalRead
    }
  }
})

test("permission refusal retains ownership and a safe primary error when partial-copy cleanup fails", async () => {
  const { options, profiles, tmp } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const controller = web.createController(options)
  const originalOpen = fs.openSync
  const originalRemove = fs.rmSync
  fs.openSync = (file, ...args) => {
    if (String(file).endsWith("Cookies")) throw Object.assign(new Error(PASSWORD), { code: "EPERM" })
    return originalOpen(file, ...args)
  }
  fs.rmSync = () => { throw new Error(PASSWORD) }
  try {
    const refused = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.deepEqual(refused.structuredContent, { code: "copy_source_permission" })
    assert.match(text(refused), /^COPY_SOURCE_PERMISSION:/u)
    assert.match(text(refused), /AUTH_CLEANUP_FAILED/u)
    assert.equal(text(refused).includes(PASSWORD), false)
    assert.equal(Object.keys(controller.settings.contexts).length, 1)
    assert.equal(fs.readdirSync(tmp).length, 1)
  } finally {
    fs.openSync = originalOpen
    fs.rmSync = originalRemove
    await controller.closeAll()
  }
  assert.deepEqual(fs.readdirSync(tmp), [])
})

test("mine gives a plain message when there is no profile, or it cannot be copied", async () => {
  const { options, profiles, tmp } = await setup()
  const controller = web.createController(options)
  const none = await controller.call("browser_context", { action: "open", browser: "mine" })
  assert.equal(none.isError, true)
  assert.deepEqual(none.structuredContent, { code: "browser_failure" })
  assert.match(text(none), /could not find your own Edge or Chrome profile/u)
  makeProfile(path.join(profiles, "edge"), { withProfile: false })
  const busy = await controller.call("browser_context", { action: "open", browser: "mine" })
  assert.equal(busy.isError, true)
  assert.deepEqual(busy.structuredContent, {
    code: "copy_source_policy",
    diagnostic: { role: "profile_dir", stage: "lstat", category: "filesystem_error", nativeCode: "ENOENT" },
  })
  assert.deepEqual(fs.readdirSync(tmp), [], "the failed copy left no folder")
})

test("a missing browser, a failed start and bad input each give a plain message", async () => {
  const { options, tmp } = await setup({ mode: "open-fail" })
  const noBrowser = web.createController({ ...options, exists: () => false })
  assert.match(text(await noBrowser.call("browser_context", { action: "open" })), /needs Microsoft Edge or Google Chrome/u)
  const controller = web.createController(options)
  const failed = await controller.call("browser_context", { action: "open", browser: "fresh" })
  assert.equal(failed.isError, true)
  assert.deepEqual(failed.structuredContent, { code: "browser_failure" })
  assert.equal(text(failed), "The browser did not start. Try again, or use a fresh browser. Details: Browser failed\nline two")
  assert.deepEqual(fs.readdirSync(tmp), [])
  assert.match(text(await controller.call("browser_context", { action: "open", browser: "other" })), /must be "fresh" or "mine"/u)
  assert.match(text(await controller.call("browser_context", { action: "reopen" })), /action must be "open" or "close"/u)
  assert.match(text(await controller.call("browser_context", { action: "close", contextId: "nope" })), /contextId must be/u)
  const badCommand = await controller.call("browser_command", {})
  assert.deepEqual(badCommand.structuredContent, { code: "browser_failure" })
  assert.match(text(badCommand), /contextId must be/u)
  const unknown = await controller.call("browser_other")
  assert.equal(unknown.isError, true)
  assert.deepEqual(unknown.structuredContent, { code: "unknown_door" })
  assert.equal(text(unknown), "unknown tool: browser_other. Desk Browser's tools: browser_context, browser_command.")
  assert.equal(text(await controller.call("browser_open")), "unknown tool: browser_open. Desk Browser's tools: browser_context, browser_command.")
  assert.equal(text(await controller.call("browser_contxt")), "unknown tool: browser_contxt. Desk Browser's tools: browser_context, browser_command. Did you mean browser_context?")
  const gone = await controller.call("browser_context", { action: "close", contextId: "00000000-0000-4000-8000-000000000000" })
  assert.deepEqual(json(gone), { contextId: "00000000-0000-4000-8000-000000000000", closed: true })
})

test("fresh Edge under SYSTEM names the operator recovery before installing a driver or creating a profile", async () => {
  const { options, state, tmp, calls } = await setup({ cli: false, platform: "win32" })
  const controller = web.createController({
    ...options, env: { ...options.env, USERNAME: "ordinary-user" },
    windowsIdentityReader: async () => "S-1-5-18",
  })
  for (const browser of ["fresh", undefined]) {
    const refused = await controller.call("browser_context", { action: "open", browser })
    assert.equal(refused.isError, true)
    assert.deepEqual(refused.structuredContent, { code: "browser_account_unsupported" })
    assert.match(text(refused), /Microsoft Edge cannot run under the Windows SYSTEM account/u)
    assert.match(text(refused), /operator.*non-SYSTEM Windows worker.*isolated home.*browser_context.*action "open".*browser "fresh"/u)
    assert.doesNotMatch(text(refused), /Try again|use a fresh browser/u)
    assert.equal(fs.existsSync(state), false, "no driver installation")
    assert.deepEqual(fs.readdirSync(tmp), [], "no profile or context folder")
    assert.deepEqual(calls(), [])
    assert.deepEqual(controller.settings.contexts, {})
  }
})

test("fresh Edge uses the token rather than USERNAME, and exit 1002 alone stays unclassified", async () => {
  for (const mode of ["", "open-1002"]) {
    const { options, tmp } = await setup({ mode, platform: "win32" })
    const controller = web.createController({ ...options, env: { ...options.env, USERNAME: "SYSTEM" } })
    try {
      const reply = await controller.call("browser_context", { action: "open", browser: "fresh" })
      if (mode) {
        assert.equal(reply.isError, true)
        assert.deepEqual(reply.structuredContent, { code: "browser_failure" })
        assert.match(text(reply), /exited with code 1002/u)
        assert.doesNotMatch(text(reply), /SYSTEM|BROWSER_ACCOUNT_UNSUPPORTED/u)
        assert.deepEqual(fs.readdirSync(tmp), [])
      } else assert.equal(json(reply).app, "Microsoft Edge")
    } finally {
      await controller.closeAll()
    }
  }
})

test("the Windows account check leaves fresh Chrome and non-Windows Edge unchanged", async () => {
  for (const platform of ["win32", "linux"]) {
    const { options } = await setup({ platform })
    let reads = 0
    const controller = web.createController({
      ...options,
      exists: platform === "win32" ? (file) => /Google[\\/]Chrome[\\/]Application[\\/]chrome\.exe$/u.test(file) : options.exists,
      windowsIdentityReader: async () => { reads++; return "S-1-5-18" },
    })
    try {
      assert.equal(json(await controller.call("browser_context", { action: "open" })).app, platform === "win32" ? "Google Chrome" : "Microsoft Edge")
      assert.equal(reads, 0)
    } finally {
      await controller.closeAll()
    }
  }
})

test("an unreadable Windows token is reported without blocking an ordinary Edge launch or leaking diagnostics", async () => {
  const childProcess = require("node:child_process")
  const original = childProcess.execFile
  try {
    for (const mode of ["ordinary", "malformed", "failed"]) {
      const { options } = await setup({ platform: "win32" })
      childProcess.execFile = (file, args, opts, callback) => {
        if (!args.at(-1).includes("WindowsIdentity")) return original(file, args, opts, callback)
        assert.equal(file, web.processTableCommand("win32", options.env)[0])
        assert.ok(args.includes("-NoProfile") && args.includes("-NonInteractive"))
        assert.match(args.at(-1), /WindowsIdentity.*GetCurrent\(\).*User\.Value/u)
        assert.equal(opts.timeout, 5000)
        assert.equal(opts.maxBuffer, 4096)
        assert.equal(opts.windowsHide, true)
        callback(mode === "failed" ? new Error(PASSWORD) : null, mode === "ordinary" ? "S-1-5-21-100-200-300-1001\r\n" : PASSWORD)
      }
      const controller = web.createController({ ...options, windowsIdentityReader: undefined })
      try {
        const reply = json(await controller.call("browser_context", { action: "open" }))
        assert.equal(reply.app, "Microsoft Edge")
        assert.equal(reply.note.includes("WINDOWS_ACCOUNT_UNKNOWN"), mode !== "ordinary")
        if (mode !== "ordinary") assert.match(reply.note, /operator.*check.*account.*browser_context/u)
        assert.equal(reply.note.includes(PASSWORD), false)
      } finally {
        await controller.closeAll()
      }
    }
  } finally {
    childProcess.execFile = original
  }
})

test("an unreadable Windows token keeps the original Edge failure and adds the account-check recovery", async () => {
  const { options, tmp } = await setup({ platform: "win32", mode: "open-1002" })
  const controller = web.createController({ ...options, windowsIdentityReader: async () => { throw new Error(PASSWORD) } })
  const failed = await controller.call("browser_context", { action: "open" })
  assert.equal(failed.isError, true)
  assert.deepEqual(failed.structuredContent, { code: "browser_failure" })
  assert.match(text(failed), /exited with code 1002.*WINDOWS_ACCOUNT_UNKNOWN/su)
  assert.match(text(failed), /operator.*check.*account.*browser_context/u)
  assert.equal(text(failed).includes(PASSWORD), false)
  assert.deepEqual(fs.readdirSync(tmp), [])
})

test("a fresh browser's reply points out a page's web option, and says nothing on a page without one", async () => {
  const { options } = await setup({ mode: "web-option" })
  const controller = web.createController(options)
  const { contextId } = json(await controller.call("browser_context", { action: "open" }))
  const withOption = text(await controller.call("browser_command", { contextId, args: ["snapshot"] }))
  assert.match(withOption, /desk-web: this page offers a web option, the link "Join from browser" \[ref=e4\]; click it to continue in the browser\./u)
  assert.doesNotMatch(withOption, /Open app.*\n.*offers a web option, the button/u)
})

test("a fresh browser says when its page tried to open an app, and open-app opens it when asked, never showing the link", async () => {
  const { options, calls, tmp } = await setup({ mode: "launcher" })
  const opened = []
  const openerSpawn = (file, args) => {
    opened.push(args.at(-1))
    const child = Object.assign(new EventEmitter(), { unref() {} })
    setImmediate(() => child.emit("exit", 0))
    return child
  }
  const controller = web.createController({ ...options, openerSpawn })
  const { contextId } = json(await controller.call("browser_context", { action: "open" }))
  const replies = []
  const run = async (...args) => {
    const reply = await controller.call("browser_command", { contextId, args })
    replies.push(text(reply))
    return reply
  }
  const config = JSON.parse(fs.readFileSync(path.join(tmp, `desk-browser-${contextId}`, "config.json"), "utf8"))
  assert.equal(typeof require(config.browser.initPage[0]).default, "function", "the driver watches each tab with Desk's own module")

  const nothing = text(await run("open-app"))
  assert.match(nothing, /^desk-web: Nothing was opened: .*\n- generic \[ref=e1\]/u, "the page's state comes with it")
  const held = text(await run("goto", "https://zoom.example.test/app"))
  assert.match(held, /desk-web: desk-web held back an attempt by zoom\.example\.test to open an app \(zoomus:\)\. The page offers a web option, the button "Join from browser"\. To stay in the browser, click it with \["click","f2e4"\]\. To open the app instead, run \["open-app"\]: the zoomus: link from zoom\.example\.test then opens on the person's screen, in their account\.$/u)
  assert.deepEqual(opened, [], "nothing opens by itself")
  assert.doesNotMatch(text(await run("snapshot")), /held back/u, "a launch is reported once")
  assert.match(text(await run("open-app")), /^desk-web: desk-web handed the zoomus: link from zoom\.example\.test to (?:macOS|Windows|Linux) to open\. It cannot see whether the app opened/u)
  assert.deepEqual(opened, ["zoomus://zoom.us/join?confno=SECRET_QUERY"])
  const asked = calls().length
  await run("tab-select", "0")
  assert.equal(calls().length - asked, 2, "a change of tab asks the tab that is now in front")

  await run("goto", "https://zoom.example.test/other")
  assert.match(text(await run("open-app")), /^desk-web: Nothing was opened/u, "another page drops it")
  assert.match(text(await run("goto", "https://zoom.example.test/popup")), /desk-web: desk-web held back an attempt by zoom\.example\.test to open an app \(zoomus:\) in another tab\. Run \["tab-list"\], then \["tab-select","<its number>"\]: .*\["open-app"\]/u)
  assert.match(text(await run("open-app")), /^desk-web: Nothing was opened/u, "another tab's launch opens only from that tab")
  options.env.FAKE_CLI_MODE = "launcher-stuck"
  assert.doesNotMatch(text(await run("goto", "https://zoom.example.test/app")), /held back/u)
  const stuck = await run("open-app")
  assert.equal(stuck.isError, true)
  assert.match(text(stuck), /^Run \["snapshot"\] to see what holds the page, .*nothing was opened\. a dialog is open/u)
  options.env.FAKE_CLI_MODE = "launcher"
  assert.match(text(await run("snapshot")), /held back an attempt by zoom\.example\.test/u, "a launch the tab could not answer about is told by the next reply")
  assert.equal(opened.length, 1)
  assert.equal(replies.join("\n").includes("SECRET_QUERY"), false)
  await controller.closeAll()
})

test("mine's open-app uses the system's opener too", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  const opened = []
  const openerSpawn = (file, args) => { opened.push(args.at(-1)); throw Object.assign(new Error(args.at(-1)), { code: "E2BIG" }) }
  const controller = web.createController({ ...options, authDriver: native.driver, openerSpawn })
  const { contextId } = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  const run = async (...args) => json(await controller.call("browser_command", { contextId, args }))
  await run("snapshot")
  const attempt = { url: () => "zoomus://zoom.us/join?confno=SECRET_QUERY", resourceType: () => "document", isNavigationRequest: () => true, frame: () => native.page.mainFrame(), failure: () => ({ errorText: "net::ERR_ABORTED" }) }
  native.page.emit("request", attempt)
  native.page.emit("requestfailed", attempt)
  assert.deepEqual((await run("snapshot")).appLaunch.next.at(-1), ["open-app"])
  const reply = await run("open-app")
  assert.match(reply.openApp.note, /reported a failure \(E2BIG\)/u)
  assert.deepEqual(opened, ["zoomus://zoom.us/join?confno=SECRET_QUERY"])
  assert.equal(JSON.stringify(reply).includes("SECRET_QUERY"), false)
  await controller.closeAll()
})

test("browser_command runs whatever the CLI has, and reports failures plainly", async () => {
  const { options, calls } = await setup()
  const controller = web.createController(options)
  const { contextId } = json(await controller.call("browser_context", { action: "open" }))
  const run = async (args) => text(await controller.call("browser_command", { contextId, args }))
  const before = calls().length
  for (const args of [undefined, [], [1]]) assert.match(await run(args), /args must be a list of strings/u)
  assert.equal(calls().length, before)
  // Commands and options that stay inside this context's own folder go straight to the CLI, as given.
  for (const args of [["list", "--all"], ["config-print"], ["tracing-start"], ["-s=other", "snapshot"], ["snapshot", "--session", "x"], ["snapshot", "--help"], ["--json", "list"], ["--"]]) {
    assert.doesNotMatch(await run(args), /desk-web:|again to go ahead/u, JSON.stringify(args))
    assert.deepEqual(calls().at(-1).args.slice(1), args)
  }
  assert.equal(await run(["mousewheel", "0", "-100"]), "")
  assert.equal(await run(["fill", "e1", "--", "-s", "--session=x"]), "")
  assert.equal(await run(["fill", "e1", "kill-all"]), "", "text that names a command is only text")
  assert.equal(await run(["eval", "fail-quiet"]), "The command failed.")
  assert.equal(await run(["eval", "fail-loud"]), "boom")
  const optionsOnly = await controller.call("browser_command", { contextId, args: ["--json"] })
  assert.equal(optionsOnly.isError, false, "options with no command go to the CLI, which answers for itself")
  assert.equal(calls().at(-1).args.at(-1), "--json")
  const unknown = await controller.call("browser_command", { contextId, args: ["clik", "e1"] })
  assert.equal(unknown.structuredContent.code, "unknown_command")
  assert.match(text(unknown), /^Use a command from the list below: "clik" is not one\. browser_context opens and closes browsers\.\nplaywright-cli help/u)
  const impatient = web.createController({ ...options, commandMs: 2000 })
  const impatientId = json(await impatient.call("browser_context", { action: "open" })).contextId
  assert.match(text(await impatient.call("browser_command", { contextId: impatientId, args: ["eval", "sleep"] })), /longer than 2 seconds/u)
  await impatient.closeAll()
  await controller.closeAll()
})

test("a command that reaches other sessions' browsers is told once per context, and the same call again runs", async () => {
  const { options, calls, cliDir } = await setup()
  fs.writeFileSync(path.join(cliDir, "help.json"), JSON.stringify({ booleanOptions: ["headed", "persistent", "all"] }))
  const controller = web.createController(options)
  const open = async () => json(await controller.call("browser_context", { action: "open" })).contextId
  const contextId = await open()
  // The CLI finds its command after leading options, so they do not hide it.
  for (const [args, says] of [
    [["kill-all"], /stops every Playwright browser on this machine, including ones other sessions are using/u],
    [["--session", "x", "attach", "--cdp=chrome"], /already running, which may be another session's or the person's own/u],
    [["--headed", "open", "--profile=/someone/else"], /on that profile folder itself, not on a copy/u],
  ]) {
    const before = calls().length
    const told = await controller.call("browser_command", { contextId, args })
    assert.equal(told.structuredContent.code, "browser_reaches_others")
    assert.match(text(told), /^Run the same command again to go ahead\. /u)
    assert.match(text(told), says)
    assert.equal(calls().length, before)
    for (let again = 0; again < 2; again++) assert.equal((await controller.call("browser_command", { contextId, args })).isError, false)
    assert.equal(calls().length, before + 2)
  }
  const other = await open()
  for (const args of [["--json", "kill-all"], ["--json", "true", "kill-all"], ["--persistent", "kill-all"], ["-s", "x", "kill-all"], ["-s=x", "kill-all"], ["-n5", "kill-all"], ["--no-color", "kill-all"], ["--", "kill-all"]]) {
    delete controller.settings.contexts[other].notes["kill-all"]
    assert.equal((await controller.call("browser_command", { contextId: other, args })).structuredContent.code, "browser_reaches_others", JSON.stringify(args))
  }
  delete controller.settings.contexts[other].notes["kill-all"]
  const together = await Promise.all([1, 2].map(() => controller.call("browser_command", { contextId: other, args: ["kill-all"] })))
  for (const told of together) assert.equal(told.structuredContent.code, "browser_reaches_others", "sent together, so neither had read the note")
  await controller.closeAll()
})

test("a command that ends this context's browser or can show a window on the person's screen says so after it runs", async () => {
  const { options } = await setup()
  const controller = web.createController(options)
  const { contextId } = json(await controller.call("browser_context", { action: "open" }))
  const run = async (args) => text(await controller.call("browser_command", { contextId, args }))
  for (const name of ["close", "close-all", "delete-data", "detach"]) {
    assert.match(await run([name]), /desk-web: this context's own browser is stopped too\. To start it here again, send \["open","--config=config\.json"\]/u, name)
  }
  for (const args of [["show"], ["tray"], ["open", "--headed"]]) assert.match(await run(args), /desk-web: this can put a window on the person's screen\./u, args[0])
  assert.doesNotMatch(await run(["open", "--config=config.json"]), /desk-web:/u)
  await controller.closeAll()
})

// A slow Node start can consume either short budget before the fake CLI even logs the open (#3350).
// Advance Desk's clock only once the child has armed a stall. Processes, pipes and cleanup stay real.
async function openWithStallClock(t, mode, { retry = true } = {}) {
  const fixture = await setup({ mode })
  const budgets = retry ? { openMs: 1000, firstOpenMs: 600, retryMinMs: 500 } : { openMs: 1000 }
  const controller = web.createController({ ...fixture.options, ...budgets, idleMs: 0 })
  const childProcess = require("node:child_process")
  const { execFile } = childProcess
  let active, disposed = false
  const observe = t.mock.method(childProcess, "execFile", (node, args, options, done) => {
    if (args[0] !== path.join(fixture.cliDir, "cli.js")) return execFile(node, args, options, done)
    active = execFile(node, args, options, (...reply) => {
      // A late callback must not launch a retry after the guard has ended the test.
      if (!disposed) done(...reply)
    })
    return active
  })
  const stopped = []
  const failure = Promise.withResolvers()
  // Arm the real deadline before freezing time so even a lost execFile callback fails the test.
  const deadline = setTimeout(() => failure.reject(new Error(`${mode} exceeded the real-time guard`)), 20000)
  const clock = t.mock.timers
  clock.enable({ apis: ["Date", "setTimeout"], now: Date.now() })
  const watch = setInterval(() => {
    try {
      const attempt = stopped.length + 1
      if (!fs.existsSync(path.join(fixture.cliDir, `stalled-${attempt}`))) return
      const ms = attempt === 1 ? budgets.firstOpenMs ?? budgets.openMs : budgets.retryMinMs
      clock.tick(ms - 1)
      assert.ok(!active.killed && running(active.pid), `attempt ${attempt} must still be running at ${ms - 1} ms`)
      clock.tick(1)
      assert.ok(active.killed, `attempt ${attempt} must be stopped at ${ms} ms`)
      stopped.push(active)
    } catch (error) { failure.reject(error) }
  }, 10)
  try {
    const opening = controller.call("browser_context", { action: "open", browser: "fresh" })
    const result = await Promise.race([opening, failure.promise])
    assert.ok(stopped.every((child) => child.signalCode !== null || child.exitCode !== null), "each stopped CLI exited")
    t.after(() => controller.closeAll())
    return { ...fixture, controller, result, stopped }
  } finally {
    disposed = true
    clearInterval(watch)
    clock.reset()
    clearTimeout(deadline)
    observe.mock.restore()
    if (active?.pid && active.exitCode === null && active.signalCode === null) {
      const closed = once(active, "close", { signal: AbortSignal.timeout(2000) })
      active.kill("SIGKILL")
      await closed
    }
  }
}
const openCount = (calls) => calls().filter((call) => call.args[1] === "open").length

test("a start that hangs past its budget says it timed out", async (t) => {
  const { result, tmp } = await openWithStallClock(t, "open-hang-loud", { retry: false })
  assert.equal(text(result), "The browser did not start within 1 seconds and was stopped. Try again, or use a fresh browser. Details: Waiting for the browser")
  assert.deepEqual(fs.readdirSync(tmp), [])
})

test("a fresh start that stalls is stopped, and tried once more in a new context", async (t) => {
  const { controller, result, tmp, root, calls, stopped } = await openWithStallClock(t, "open-stall-once")
  const opened = json(result)
  assert.equal(opened.retried, true)
  assert.equal(stopped.length, 1)
  assert.deepEqual(calls().map((call) => call.args[1]), ["open", "close", "open"])
  const [first, closed, second] = calls()
  assert.notEqual(path.basename(first.cwd), path.basename(second.cwd), "the second try has its own context folder")
  assert.equal(path.basename(second.cwd), `desk-browser-${opened.contextId}`)
  assert.equal(closed.cwd, first.cwd, "the stalled try was closed")
  assert.equal(fs.existsSync(path.join(tmp, path.basename(first.cwd))), false, "the stalled try's folder is gone")
  assert.deepEqual(fs.readdirSync(tmp), [path.basename(second.cwd)], "only the opened context's folder is left")
  assert.deepEqual(fakesRunning(root), [])
  await controller.closeAll()
  assert.deepEqual(fs.readdirSync(tmp), [])
})

test("a fresh start stopped for stalling is not taken for opened when the CLI exits 0 on the stop", async (t) => {
  const { controller, result, tmp, calls, stopped } = await openWithStallClock(t, "open-stall-exit-zero")
  const opened = json(result)
  if (!isWindows) assert.equal(stopped[0].exitCode, 0)
  assert.equal(opened.retried, true, "the stopped try is tried again, not reported as the open browser")
  assert.equal(openCount(calls), 2)
  await controller.closeAll()
  assert.deepEqual(fs.readdirSync(tmp), [])
})

test("a fresh start that stalls on both tries says so, and leaves nothing behind", async (t) => {
  const { result: stalled, tmp, root, calls, stopped } = await openWithStallClock(t, "open-hang")
  assert.equal(stalled.isError, true)
  assert.equal(stopped.length, 2)
  assert.equal(text(stalled), "The browser did not start: the first try did not start within 0.6 seconds and was stopped, and the second try did not start within 0.5 seconds and was stopped. Try again, or use a fresh browser.")
  assert.equal(openCount(calls), 2)
  assert.deepEqual(fs.readdirSync(tmp), [])
  assert.deepEqual(fakesRunning(root), [])
})

test("a stalled first try and a failed second try are both reported", async (t) => {
  const { result: failed, tmp, calls } = await openWithStallClock(t, "open-stall-then-fail")
  assert.equal(failed.isError, true)
  assert.equal(text(failed), "The browser did not start: the first try did not start within 0.6 seconds and was stopped, and the second try failed. Try again, or use a fresh browser. Details: Browser failed\nline two")
  assert.equal(openCount(calls), 2)
  assert.deepEqual(fs.readdirSync(tmp), [])
})

test("a fresh start that times out while printing is tried again, and one that exits with an error is not", async (t) => {
  // Chrome prints warnings while it hangs (D-Bus on Linux), so output is no sign of progress (#763).
  const loud = await openWithStallClock(t, "open-hang-loud")
  assert.equal(text(loud.result), "The browser did not start: the first try did not start within 0.6 seconds and was stopped, and the second try did not start within 0.5 seconds and was stopped. Try again, or use a fresh browser. Details: Waiting for the browser")
  assert.equal(openCount(loud.calls), 2)
  assert.deepEqual(fs.readdirSync(loud.tmp), [])
  const failing = await openWithStallClock(t, "open-fail")
  assert.equal(text(failing.result), "The browser did not start. Try again, or use a fresh browser. Details: Browser failed\nline two")
  assert.equal(openCount(failing.calls), 1)
  assert.deepEqual(fs.readdirSync(failing.tmp), [])
})

test("an unexpected error is reported as such", async () => {
  const { options, root } = await setup()
  const controller = web.createController({ ...options, tmpDir: path.join(root, "missing") })
  const result = await controller.call("browser_context", { action: "open" })
  assert.equal(result.isError, true)
  assert.match(text(result), /^Call the browser tool again: Desk's browser hit an unexpected problem: /u)
})

const running = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== "ESRCH"
  }
}

// Windows reads only the requested candidate PIDs (up to 32) and only ProcessId/CommandLine, encoding each CommandLine
// as UTF-8 base64 with .NET BCL calls so PowerShell never loads Select-Object/ConvertTo-Json or scans every OS process.
// Each stage is announced on stderr with its wall-clock time so a read that does not finish names the stage it reached.
// An unreadable table fails the test; it is never taken for an empty one.
function windowsFixtureTableScript(pids) {
  const filtered = Array.isArray(pids) && pids.length > 0 && pids.length <= 32
  const filter = filtered
    ? ` -Filter '${pids.map((pid) => {
      assert.ok(Number.isSafeInteger(pid) && pid > 0, `invalid fixture PID: ${pid}`)
      return `ProcessId=${pid}`
    }).join(" OR ")}'`
    : ""
  return [
    "$ErrorActionPreference='Stop'",
    "function mark($n){[Console]::Error.WriteLine('stage '+$n+' '+[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())}",
    "mark 'shell'",
    `$rows=@(Get-CimInstance -ClassName Win32_Process -Property @('ProcessId','CommandLine')${filter})`,
    "mark 'cim'",
    "foreach($r in $rows){if($null -ne $r){[Console]::Out.WriteLine($r.ProcessId.ToString()+' '+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$r.CommandLine)))}}",
    "mark 'out'",
  ].join(";")
}
function parseWindowsFixtureTable(stdout) {
  return stdout.split(/\r?\n/u).filter(Boolean).map((line) => {
    const match = /^(\d+) ([A-Za-z0-9+/=]*)$/u.exec(line)
    assert.ok(match, `unexpected Windows fixture process table row: ${JSON.stringify(line)}`)
    return { pid: Number(match[1]), command: Buffer.from(match[2], "base64").toString("utf8") }
  })
}
const tableStages = (stderr, began) => (stderr.match(/^stage \w+ \d+$/gmu) ?? []).map((line) => {
  const [, name, at] = line.split(" ")
  return `${name}+${Number(at) - began}ms`
}).join(" ")
const fixtureTableCommand = (pids) => isWindows
  ? [web.processTableCommand("win32", process.env)[0], ["-NoProfile", "-NonInteractive", "-Command", windowsFixtureTableScript(pids)]]
  : ["ps", ["-A", "-o", "pid=", "-o", "command="]]

function readFixtureTable([file, args], timeout = 20000) {
  const began = Date.now()
  const result = spawnSync(file, args, { encoding: "utf8", timeout, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 })
  const stages = tableStages(result.stderr ?? "", began)
  const took = Date.now() - began
  assert.equal(result.status, 0, `fixture process table failed (${result.error?.code ?? result.signal ?? "no signal"}) after ${took}ms; stages reached: ${stages || "none"}: ${result.stderr}`)
  return { stdout: result.stdout, took, stages }
}

// A first PowerShell start on a fresh Windows runner takes 1.5 to 6.3 s, 0.1 s once warm, and is the one stage that varies
// (#1848: 27 fresh runners). Warm the PowerShell/CIM provider once for process.pid before any test so neither a live-PID
// fixture check nor web.readProcessTable hits the cold start; every assertion read still has the same 20 s bound and fails explicitly.
if (isWindows && !sourceOnly) {
  try {
    const warm = readFixtureTable(fixtureTableCommand([process.pid]))
    console.log(`# fixture process table warm-up: ${warm.took}ms, stages ${warm.stages}`)
  } catch (error) {
    console.log(`# fixture process table warm-up did not finish: ${error.message.split("\n")[0]}`)
  }
}

function fakeProcessTable(pids) {
  const { stdout } = readFixtureTable(fixtureTableCommand(pids))
  if (isWindows) return parseWindowsFixtureTable(stdout)
  return stdout.split(/\r?\n/u).flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line)
    return match ? [{ pid: Number(match[1]), command: match[2] }] : []
  })
}

test("a fixture process table that does not finish fails and names the stage it reached", () => {
  const stalls = [process.execPath, ["-e", "console.error('stage shell ' + Date.now()); setInterval(() => {}, 1000)"]]
  assert.throws(() => readFixtureTable(stalls, 1000), /fixture process table failed \(ETIMEDOUT\) after \d+ms; stages reached: shell\+\d+ms:/u)
  assert.throws(() => readFixtureTable([process.execPath, ["-e", "process.exit(3)"]]), /fixture process table failed \(no signal\) after \d+ms; stages reached: none:/u)
})

test("windowsFixtureTableScript filters candidate PIDs without JSON cmdlets and parses base64 command lines", () => {
  const filtered = windowsFixtureTableScript([12, 34])
  assert.match(filtered, /-ClassName Win32_Process -Property @\('ProcessId','CommandLine'\) -Filter 'ProcessId=12 OR ProcessId=34'/u)
  assert.doesNotMatch(filtered, /ConvertTo-Json|Select-Object/u)
  assert.doesNotMatch(windowsFixtureTableScript([]), /-Filter/u)
  assert.throws(() => windowsFixtureTableScript([0]), /invalid fixture PID/u)
  assert.throws(() => windowsFixtureTableScript([-5]), /invalid fixture PID/u)

  const sample = `node "C:\\Users\\café\\fake-daemon.js"`
  const encoded = Buffer.from(sample, "utf8").toString("base64")
  assert.deepEqual(parseWindowsFixtureTable(""), [])
  assert.deepEqual(parseWindowsFixtureTable(`4 \r\n1234 ${encoded}\r\n`), [
    { pid: 4, command: "" },
    { pid: 1234, command: sample },
  ])
  assert.throws(() => parseWindowsFixtureTable("not a row\n"), /unexpected Windows fixture process table row/u)

  if (!sourceOnly) {
    const selfRows = fakeProcessTable([process.pid])
    const expectedToken = path.basename(process.argv[1] || process.execPath).toLowerCase()
    assert.ok(selfRows.some((row) => row.pid === process.pid && row.command.toLowerCase().includes(expectedToken)), JSON.stringify(selfRows))
    const missingRows = fakeProcessTable([2147483647])
    if (isWindows) assert.deepEqual(missingRows, [])
    else assert.equal(missingRows.some((row) => row.pid === 2147483647), false)
  }
})

// The log's PIDs can be reused; only this fixture's unique script paths identify its fakes.
// Skip reading the native process table when no logged PID is alive (no log or every PID returns ESRCH);
// whenever any logged PID is live (leaked or reused), qualify it against the native table and fail explicitly if unreadable.
const fakesRunning = (root, table, readTable = fakeProcessTable) => {
  const log = path.join(root, "daemons.log")
  const pids = new Set(fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").split(/\s+/u).filter(Boolean).map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 0)
    : [])
  if (pids.size === 0) return []
  const scripts = ["fake-daemon.js", "fake-browser.js"].map((file) => path.join(root, file))
  if (table === undefined) {
    const livePids = [...pids].filter(running)
    if (livePids.length === 0) return []
    table = readTable(livePids)
  }
  return table.filter((row) => pids.has(row.pid) && scripts.some((script) => row.command.includes(script))).map((row) => row.pid)
}

test("fakesRunning skips the process table when no logged PID is alive and qualifies live PIDs explicitly", async () => {
  const root = await mkTempRoot("desk-web-fakes-running-")
  let reads = 0
  const spy = (pids) => { reads += 1; return pids.map((pid) => ({ pid, command: "node unrelated.js" })) }
  assert.deepEqual(fakesRunning(root, undefined, spy), [])
  assert.equal(reads, 0, "no table read when daemons.log is absent")

  fs.writeFileSync(path.join(root, "daemons.log"), "2147483647\n")
  assert.deepEqual(fakesRunning(root, undefined, spy), [])
  assert.equal(reads, 0, "no table read when every logged PID is already dead")

  fs.writeFileSync(path.join(root, "daemons.log"), `${process.pid} 2147483647\n`)
  const seen = []
  assert.deepEqual(fakesRunning(root, undefined, (pids) => { seen.push(pids); return spy(pids) }), [])
  assert.deepEqual(seen, [[process.pid]], "only live candidate PIDs are queried and unrelated live processes are refused")

  assert.throws(() => fakesRunning(root, undefined, () => { throw new Error("table unreadable") }), /table unreadable/u)
})

test("a reused fixture PID does not identify another process as a fake browser", async () => {
  const root = await mkTempRoot("desk-web-reused-pid-")
  fs.writeFileSync(path.join(root, "daemons.log"), "42420003 42420004\n")
  assert.deepEqual(fakesRunning(root, [
    { pid: 42420003, command: "node unrelated.js" },
    { pid: 42420004, command: `node "${path.join(root, "fake-browser.js")}"` },
    { pid: 42420005, command: `node "${path.join(root, "fake-daemon.js")}"` },
  ]), [42420004])
})

// A test that starts fake daemons stops any that are left, so a leak fails the test instead of keeping the runner alive.
const stopFakes = (t, root) => t.after(() => {
  for (const pid of fakesRunning(root)) {
    try {
      process.kill(pid)
    } catch {
      // Already gone.
    }
  }
})

const recorded = (tmp, contextId) => JSON.parse(fs.readFileSync(path.join(tmp, `desk-browser-${contextId}`, "owner.json"), "utf8")).processes ?? []

test("close ends the browser and the CLI daemon the context started, even when the CLI's close leaves them running", { timeout: 180000, skip: sourceOnly }, async (t) => {
  const { options, tmp, root } = await setup({ mode: "daemon-leak" })
  stopFakes(t, root)
  const controller = web.createController({ ...options, exitWaitMs: 500 })
  const first = json(await controller.call("browser_context", { action: "open" })).contextId
  const second = json(await controller.call("browser_context", { action: "open" })).contextId
  const { daemon, browser } = JSON.parse(fs.readFileSync(path.join(tmp, `desk-browser-${first}`, "daemon.json"), "utf8"))
  const others = JSON.parse(fs.readFileSync(path.join(tmp, `desk-browser-${second}`, "daemon.json"), "utf8"))
  // Windows adds the console host the fake browser gets, so the record holds at least these two.
  const firstPids = recorded(tmp, first).map((entry) => entry.pid)
  assert.ok(firstPids.includes(daemon) && firstPids.includes(browser), JSON.stringify(firstPids))
  assert.ok(recorded(tmp, first).every((entry) => typeof entry.start === "string" && entry.start.length > 0))

  assert.deepEqual(json(await controller.call("browser_context", { action: "close", contextId: first })), { contextId: first, closed: true })
  assert.deepEqual([running(daemon), running(browser)], [false, false])
  assert.deepEqual([running(others.daemon), running(others.browser)], [true, true], "another context's processes are left alone")
  assert.deepEqual(fakesRunning(root).sort((a, b) => a - b), [others.daemon, others.browser].sort((a, b) => a - b), "live fixture processes are qualified from the native table")

  // Server exit closes the rest the same way.
  await controller.closeAll()
  assert.deepEqual([running(others.daemon), running(others.browser)], [false, false])
  assert.equal(fs.existsSync(path.join(tmp, `desk-browser-${second}`)), false)
  assert.deepEqual(fakesRunning(root), [])
})

test("close kills nothing when the CLI's close already ended the browser, and copes with an unreadable process table", { timeout: 180000, skip: sourceOnly }, async (t) => {
  const { options, tmp, root } = await setup({ mode: "daemon" })
  stopFakes(t, root)
  let reads = 0
  const realTable = () => web.readProcessTable(process.platform, process.env)
  const controller = web.createController({ ...options, exitWaitMs: 500, processTable: () => (reads++ === 0 ? realTable() : null) })
  const blind = json(await controller.call("browser_context", { action: "open" })).contextId
  const { daemon, browser } = JSON.parse(fs.readFileSync(path.join(tmp, `desk-browser-${blind}`, "daemon.json"), "utf8"))
  assert.ok(recorded(tmp, blind).length >= 2)
  assert.deepEqual(json(await controller.call("browser_context", { action: "close", contextId: blind })), { contextId: blind, closed: true })
  assert.deepEqual([running(daemon), running(browser)], [false, false])

  const seeing = web.createController({ ...options, exitWaitMs: 500 })
  const id = json(await seeing.call("browser_context", { action: "open" })).contextId
  const seen = JSON.parse(fs.readFileSync(path.join(tmp, `desk-browser-${id}`, "daemon.json"), "utf8"))
  await seeing.call("browser_context", { action: "close", contextId: id })
  assert.equal(fs.existsSync(path.join(tmp, `desk-browser-${id}`)), false)
  assert.deepEqual([running(seen.daemon), running(seen.browser)], [false, false])

  const unreadable = web.createController({ ...options, processTable: () => null })
  const lost = json(await unreadable.call("browser_context", { action: "open" })).contextId
  assert.deepEqual(recorded(tmp, lost), [], "with no process table nothing is recorded")
  const pids = JSON.parse(fs.readFileSync(path.join(tmp, `desk-browser-${lost}`, "daemon.json"), "utf8"))
  await unreadable.call("browser_context", { action: "close", contextId: lost })
  assert.deepEqual([running(pids.daemon), running(pids.browser)], [false, false])
  assert.deepEqual(fakesRunning(root), [])
})

test("a process table that is unreadable on the first read is read again, so the daemon and browser are still recorded", { timeout: 180000, skip: sourceOnly }, async (t) => {
  const { options, tmp, root } = await setup({ mode: "daemon-leak" })
  stopFakes(t, root)
  let reads = 0
  const controller = web.createController({ ...options, exitWaitMs: 500, processTable: () => (reads++ === 0 ? null : web.readProcessTable(process.platform, process.env)) })
  const id = json(await controller.call("browser_context", { action: "open" })).contextId
  assert.ok(reads >= 2, "the table was read again")
  const { daemon, browser } = JSON.parse(fs.readFileSync(path.join(tmp, `desk-browser-${id}`, "daemon.json"), "utf8"))
  const pids = recorded(tmp, id).map((entry) => entry.pid)
  assert.ok(pids.includes(daemon) && pids.includes(browser), JSON.stringify(pids))
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, `desk-browser-${id}`, "owner.json"), "utf8")).processesUnknown, undefined)

  assert.deepEqual(json(await controller.call("browser_context", { action: "close", contextId: id })), { contextId: id, closed: true })
  assert.deepEqual([running(daemon), running(browser)], [false, false])
  assert.deepEqual(fakesRunning(root), [])
})

test("a context whose process table never lists its daemon is marked processesUnknown, and close says so", { timeout: 180000, skip: sourceOnly }, async (t) => {
  const { options, tmp, root } = await setup({ mode: "daemon" })
  stopFakes(t, root)
  const controller = web.createController({ ...options, exitWaitMs: 500, processTable: () => null })
  const id = json(await controller.call("browser_context", { action: "open" })).contextId
  const owner = JSON.parse(fs.readFileSync(path.join(tmp, `desk-browser-${id}`, "owner.json"), "utf8"))
  assert.equal(owner.processesUnknown, true)
  assert.deepEqual(recorded(tmp, id), [])

  const closed = json(await controller.call("browser_context", { action: "close", contextId: id }))
  assert.deepEqual(Object.keys(closed).sort(), ["closed", "contextId", "hint", "processesUnknown"])
  assert.equal(closed.processesUnknown, true)
  assert.match(closed.hint, /did not list them, so a browser it opened may still be running/u)
  assert.equal(fs.existsSync(path.join(tmp, `desk-browser-${id}`)), false)
})

test("a daemon that failed to start is ended, and a PID that is already gone records nothing", { timeout: 180000, skip: sourceOnly }, async (t) => {
  const failed = await setup({ mode: "daemon-open-fail" })
  stopFakes(t, failed.root)
  const controller = web.createController({ ...failed.options, exitWaitMs: 500 })
  const result = await controller.call("browser_context", { action: "open" })
  assert.match(text(result), /The browser did not start.*Daemon pid=\d+/su)
  const record = fs.readdirSync(failed.tmp)
  assert.deepEqual(record, [], "the failed context's folder is gone")
  assert.deepEqual(fakesRunning(failed.root), [], "the failed context's daemon and browser are gone")
  const ghost = await setup({ mode: "ghost" })
  const opened = json(await web.createController(ghost.options).call("browser_context", { action: "open" }))
  assert.deepEqual(recorded(ghost.tmp, opened.contextId), [])
})

test("the process table is read with ps, or with PowerShell from the Windows folder, and an unreadable one is null", { timeout: 120000, skip: sourceOnly }, async (t) => {
  assert.deepEqual(web.processTableCommand("darwin", {}), ["ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "lstart="]])
  assert.equal(web.processTableCommand("win32", { SystemRoot: "D:\\Win" })[0], "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
  assert.equal(web.processTableCommand("win32", { windir: "E:\\W" })[0], "E:\\W\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
  assert.equal(web.processTableCommand("win32", {})[0], "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
  assert.match(web.processTableCommand("win32", {})[1].at(-1), /Win32_Process.*ProcessId.*ParentProcessId.*ToFileTimeUtc/u)
  assert.deepEqual(web.parseProcessTable("  12   1 Sun Oct 25 16:28:30 2026\r\nnoise\n\n40 12 133000000000000000\n"), [
    { pid: 12, ppid: 1, start: "Sun Oct 25 16:28:30 2026" }, { pid: 40, ppid: 12, start: "133000000000000000" },
  ])
  assert.equal(await web.readProcessTable("win32", { SystemRoot: path.join(os.tmpdir(), "desk-no-windows-here") }), null)
  const begun = Date.now()
  const table = await web.readProcessTable(process.platform, process.env)
  t.diagnostic(`process table: ${table?.length} processes in ${Date.now() - begun} ms`)
  assert.ok(table.some((row) => row.pid === process.pid && row.ppid === process.ppid))
})

test("a process counts as a child only if it started no earlier than its parent, since Windows reuses a dead parent's PID", () => {
  const dates = [{ pid: 10, ppid: 1, start: "Sun Oct 25 16:00:00 2026" }, { pid: 11, ppid: 10, start: "Sun Oct 25 16:00:05 2026" },
    { pid: 12, ppid: 10, start: "Sun Oct 25 15:00:00 2026" }, { pid: 13, ppid: 11, start: "Sun Oct 25 16:01:00 2026" }]
  assert.deepEqual(web.liveTree(dates, [{ pid: 10, start: "Sun Oct 25 16:00:00 2026" }]).map((entry) => entry.pid), [10, 11, 13])
  assert.deepEqual(web.liveTree(dates, [{ pid: 10, start: "Sun Oct 25 15:59:59 2026" }]), [], "a reused PID is not the recorded process")
  const filetimes = [{ pid: 20, ppid: 4, start: "134062272000000000" }, { pid: 21, ppid: 20, start: "134062272010000000" }, { pid: 22, ppid: 20, start: "134062271990000000" }]
  assert.deepEqual(web.liveTree(filetimes, [{ pid: 20, start: "134062272000000000" }]).map((entry) => entry.pid), [20, 21])
})

test("closing retries a folder the browser still holds, and reports one that stays locked", async () => {
  const { options, tmp } = await setup()
  const controller = web.createController(options)
  const original = fs.rmSync
  const busy = Object.assign(new Error("busy"), { code: "EBUSY" })
  try {
    const first = json(await controller.call("browser_context", { action: "open" }))
    let refusals = 1
    fs.rmSync = (...args) => { if (refusals-- > 0) throw busy; return original(...args) }
    assert.equal((await controller.call("browser_context", { action: "close", contextId: first.contextId })).isError, false)
    assert.equal(fs.existsSync(path.join(tmp, `desk-browser-${first.contextId}`)), false)
    const second = json(await controller.call("browser_context", { action: "open" }))
    fs.rmSync = () => { throw busy }
    const locked = await controller.call("browser_context", { action: "close", contextId: second.contextId })
    assert.equal(locked.isError, true)
    assert.match(text(locked), /BROWSER_INTERNAL_FAILURE/u)
  } finally {
    fs.rmSync = original
  }
})

// ---- installing playwright-core ----

test("the first open installs playwright-core once, even when two opens race", async () => {
  const { options, calls } = await setup({ cli: false, npmMode: "slow" })
  const controller = web.createController(options)
  const [a, b] = await Promise.all([controller.call("browser_context", { action: "open" }), controller.call("browser_context", { action: "open" })])
  assert.equal(a.isError, false, text(a))
  assert.equal(b.isError, false, text(b))
  assert.equal(calls().filter((call) => call.args[1] === "open").length, 2)
  await controller.closeAll()
})

test("install failures give plain messages", async () => {
  for (const [npmMode, expected] of [["fail", /npm said: npm ERR! offline$/u], ["fail-quiet", /npm said: nothing$/u], ["empty", /npm said: nothing$/u], ["race-broken", /could not put it in place/u]]) {
    const { options, state } = await setup({ cli: false, npmMode })
    const result = await web.createController(options).call("browser_context", { action: "open" })
    assert.equal(result.isError, true, npmMode)
    assert.match(text(result), expected, npmMode)
    assert.deepEqual(fs.readdirSync(state).filter((name) => name.startsWith("install-")), [], "a failed install leaves no staging folder")
  }
  const { options } = await setup({ cli: false })
  const noNpm = await web.createController({ ...options, npmCli: null }).call("browser_context", { action: "open" })
  assert.match(text(noNpm), /could not find npm next to Node/u)
})

test("an install another Desk process finished first is used", async () => {
  const { options } = await setup({ cli: false, npmMode: "race-ok" })
  const controller = web.createController(options)
  const result = await controller.call("browser_context", { action: "open" })
  assert.equal(result.isError, false, text(result))
  await controller.closeAll()
})

test("a controller with no options uses the real process settings", () => {
  const controller = web.createController()
  assert.equal(controller.settings.node, process.execPath)
  assert.equal(controller.settings.platform, process.platform)
  assert.ok(controller.settings.stateRoot.length > 0)
})

test("the state folder follows XDG_STATE_HOME, else the home folder, and mine looks in the browser's own profile folder", async () => {
  const home = path.join(repoRoot, "no-such-home")
  assert.equal(web.createController({ env: {}, homeDir: home }).settings.stateRoot, path.join(home, ".local", "state", "ouroboros-skills", "desk", "browser"))
  assert.equal(web.createController({ env: { XDG_STATE_HOME: "/x" }, homeDir: home }).settings.stateRoot, path.join("/x", "ouroboros-skills", "desk", "browser"))
  const { options } = await setup()
  const result = await web.createController({ ...options, homeDir: home, profileRoots: undefined }).call("browser_context", { action: "open", browser: "mine" })
  assert.match(text(result), /could not find your own Edge or Chrome profile/u)
})

// ---- leftovers ----

test("startup closes contexts whose Desk process is gone, and keeps the rest", async () => {
  const { options, tmp, calls } = await setup()
  const dead = spawnSync(process.execPath, ["-e", ""]).pid
  const make = (id, owner, config = true) => {
    const dir = path.join(tmp, `desk-browser-${id}`)
    fs.mkdirSync(dir)
    if (owner !== undefined) fs.writeFileSync(path.join(dir, "owner.json"), owner)
    if (config) fs.writeFileSync(path.join(dir, "config.json"), "{}")
    return dir
  }
  const stale = make("11111111-1111-4111-8111-111111111111", JSON.stringify({ pid: dead, browser: "fresh" }))
  const staleNoConfig = make("44444444-4444-4444-8444-444444444444", JSON.stringify({ pid: dead, browser: "fresh" }), false)
  const alive = make("22222222-2222-4222-8222-222222222222", JSON.stringify({ pid: process.pid }))
  const noOwner = make("33333333-3333-4333-8333-333333333333", undefined)
  const other = path.join(tmp, "desk-browser-not-an-id")
  fs.mkdirSync(other)
  await web.createController(options).sweep()
  assert.equal(fs.existsSync(stale), false)
  assert.equal(fs.existsSync(staleNoConfig), false)
  assert.equal(fs.existsSync(alive), true)
  assert.equal(fs.existsSync(noOwner), true)
  assert.equal(fs.existsSync(other), true)
  assert.deepEqual(calls().map((call) => call.args[1]), ["close"])

  const { options: noCli, tmp: tmp2 } = await setup({ cli: false })
  const leftover = path.join(tmp2, "desk-browser-55555555-5555-4555-8555-555555555555")
  fs.mkdirSync(leftover)
  fs.writeFileSync(path.join(leftover, "owner.json"), JSON.stringify({ pid: dead, browser: "fresh" }))
  fs.writeFileSync(path.join(leftover, "config.json"), "{}")
  await web.createController(noCli).sweep()
  assert.equal(fs.existsSync(leftover), false)

  const notAFolder = path.join(tmp2, "file")
  fs.writeFileSync(notAFolder, "x")
  assert.ok(await web.createController({ ...noCli, tmpDir: notAFolder }).sweep() instanceof Error)
  await web.createController({ ...noCli, tmpDir: path.join(tmp2, "missing") }).sweep()
})

// ---- the MCP server ----

function server(options) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const signals = new EventEmitter()
  let exitCode = null
  let buffered = ""
  const waiting = new Map()
  const received = []
  stdout.setEncoding("utf8")
  stdout.on("data", (chunk) => {
    buffered += chunk
    let newline
    while ((newline = buffered.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffered.slice(0, newline))
      buffered = buffered.slice(newline + 1)
      received.push(message)
      waiting.get(message.id)?.(message)
    }
  })
  const done = web.serve({ ...options, stdin, stdout, signals, exit: (code) => { exitCode = code } })
  let next = 0
  const request = (method, params) => new Promise((resolve) => {
    const id = ++next
    waiting.set(id, resolve)
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  })
  return { stdin, stdout, signals, done, request, received, exitCode: () => exitCode }
}

test("the MCP transport preserves safe error codes and rejects spoofed exception fields", async (t) => {
  const { options } = await setup()
  let failure = auth.fail("AUTH_SNAPSHOT_INVALIDATED; retained cleanup uncertainty: AUTH_CLOSE_FAILED")
  const s = server({ ...options, exists: () => { throw failure } })
  try {
    const native = await s.request("tools/call", { name: "browser_context", arguments: { action: "open" } })
    assert.equal(native.result.isError, true)
    assert.deepEqual(native.result.structuredContent, { code: "auth_snapshot_invalidated" })
    assert.equal(native.result.content[0].text, failure.message)
    const legacy = await s.request("tools/call", { name: "browser_command", arguments: {} })
    assert.equal(legacy.result.isError, true)
    assert.deepEqual(legacy.result.structuredContent, { code: "browser_failure" })
    failure = { message: PASSWORD, code: "AUTH_SNAPSHOT_INVALIDATED", plain: true }
    const opaque = await s.request("tools/call", { name: "browser_context", arguments: { action: "open" } })
    assert.deepEqual(opaque.result.structuredContent, { code: "browser_internal_failure" })
    assert.equal(opaque.result.content[0].text.includes(PASSWORD), false)
    t.diagnostic("Synthetic-data MCP wire replies: " + JSON.stringify([native, legacy, opaque]))
  } finally {
    s.stdin.end()
    await s.done
  }
})

test("the MCP server answers the handshake, lists the tools and runs calls", async () => {
  const { options, tmp } = await setup()
  const s = server(options)
  const init = await s.request("initialize", { protocolVersion: "2025-03-26" })
  assert.equal(init.result.protocolVersion, "2025-03-26")
  assert.equal(init.result.serverInfo.name, "desk-web")
  assert.equal((await s.request("initialize")).result.protocolVersion, "2025-06-18")
  assert.deepEqual(await s.request("ping"), { jsonrpc: "2.0", id: 3, result: {} })
  assert.deepEqual((await s.request("tools/list")).result.tools, catalog.tools)
  assert.equal((await s.request("resources/list")).error.code, -32601)
  s.stdin.write("not json\n\n" + JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\nnull\n")
  const opened = await s.request("tools/call", { name: "browser_context", arguments: { action: "open" } })
  const { contextId } = JSON.parse(opened.result.content[0].text)
  assert.ok(fs.existsSync(path.join(tmp, `desk-browser-${contextId}`)))
  assert.ok(s.received.some((message) => message.id === null && message.error.code === -32700))
  s.stdin.end()
  await s.done
  assert.equal(fs.existsSync(path.join(tmp, `desk-browser-${contextId}`)), false, "ending the server closes its browsers")
})

test("when Desk goes away during a slow call, its lost answer does not keep the browser open", async () => {
  const { options, tmp } = await setup()
  const s = server(options)
  await s.request("tools/call", { name: "browser_context", arguments: { action: "open" } })
  s.request("tools/call", { name: "browser_context", arguments: { action: "open" } })
  s.stdout.destroy(new Error("write EPIPE"))
  s.stdin.end()
  await s.done
  assert.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith("desk-browser-")), [])
})

test("debugging in the Desk process that passes the answers on is named before mine opens", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const s = server(options)
  const relay = (params) => s.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/desk/relay", params }) + "\n")
  const open = () => s.request("tools/call", { name: "browser_context", arguments: { action: "open", browser: "mine" } })
  relay({ debugging: ["--require"] })
  const told = await open()
  assert.equal(told.result.structuredContent.code, "browser_debugging_on")
  assert.match(told.result.content[0].text, /Desk is running with --require, which/u)
  relay({ debugging: "nonsense" })
  const opened = await open()
  assert.equal(opened.result.isError, false)
  const snapshot = () => s.request("tools/call", { name: "browser_command", arguments: { contextId: JSON.parse(opened.result.content[0].text).contextId, args: ["snapshot"] } })
  assert.equal((await snapshot()).result.isError, false, "going ahead with --require holds for the open browser")
  relay({ debugging: ["--require", "an attached Node inspector"] })
  assert.match((await snapshot()).result.content[0].text, /Desk is running with an attached Node inspector, which/u, "but not for debugging that came on later")
  relay({ debugging: [] })
  assert.equal((await snapshot()).result.isError, false)
  s.stdin.end()
  await s.done
})

test("the server answers the handshake and lists its tools before it reads the temporary folder, and looks for left-open browsers before the first call can open one", async (t) => {
  const { options, tmp } = await setup()
  fs.mkdirSync(path.join(tmp, "someone-else"))
  const reads = []
  const { readdirSync, readFileSync } = fs
  t.mock.method(fs, "readdirSync", (dir, ...rest) => { if (dir === tmp) reads.push("folder"); return readdirSync(dir, ...rest) })
  t.mock.method(fs, "readFileSync", (file, ...rest) => { if (String(file).startsWith(path.join(tmp, "someone-else"))) reads.push("other"); return readFileSync(file, ...rest) })
  const s = server(options)
  await s.request("initialize")
  assert.deepEqual(reads, [], "nothing was read before the handshake")
  await s.request("tools/list")
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(reads, ["folder"], "read once the host has its tools, and only Desk's own folders in it")
  s.stdin.end()
  await s.done

  reads.length = 0
  const early = server(options)
  const opened = await early.request("tools/call", { name: "browser_context", arguments: { action: "open" } })
  assert.equal(opened.result.isError, false)
  await early.request("tools/list")
  early.stdin.end()
  await early.done
  assert.deepEqual(reads, ["folder"], "a call that comes first starts the one sweep")
})

test("a stop signal closes the server's browsers and exits", async () => {
  const { options, tmp } = await setup()
  const s = server(options)
  const opened = await s.request("tools/call", { name: "browser_context", arguments: { action: "open" } })
  const { contextId } = JSON.parse(opened.result.content[0].text)
  s.signals.emit("SIGTERM")
  for (let tries = 0; tries < 100 && s.exitCode() === null; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(s.exitCode(), 0)
  assert.equal(fs.existsSync(path.join(tmp, `desk-browser-${contextId}`)), false)
  s.stdin.end()
  await s.done
})

test("a failure while closing still lets the server finish and exit", async () => {
  const { options, tmp } = await setup()
  const s = server(options)
  const opened = await s.request("tools/call", { name: "browser_context", arguments: { action: "open" } })
  const { contextId } = JSON.parse(opened.result.content[0].text)
  const original = fs.rmSync
  fs.rmSync = () => { throw new Error("locked") }
  try {
    s.signals.emit("SIGINT")
    for (let tries = 0; tries < 100 && s.exitCode() === null; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50))
    s.stdin.end()
    await s.done
  } finally {
    fs.rmSync = original
  }
  assert.equal(s.exitCode(), 0)
  removeTreeSync(path.join(tmp, `desk-browser-${contextId}`))
})

// ---- real browsers ----

const real = !sourceOnly && process.env.DESK_BROWSER_REAL === "1" ? false : "real browser qualification is not part of source-only tests"

// The context's recorded processes: the CLI daemon and the browser it started, at least.
async function realProcesses(tmp, contextId) {
  const processes = recorded(tmp, contextId)
  assert.ok(processes.length >= 2, `the daemon and its browser are recorded: ${JSON.stringify(processes)}`)
  return processes
}

async function stillRunning(processes) {
  const table = await web.readProcessTable(process.platform, process.env)
  return processes.filter((entry) => table.some((row) => row.pid === entry.pid && row.start === entry.start))
}

async function realSetup() {
  const root = await mkTempRoot("desk-web-real-")
  const tmp = path.join(root, "tmp")
  fs.mkdirSync(tmp)
  const env = { ...browserEnv(root), DESK_BROWSER_STATE_DIR: path.join(root, "state") }
  const page = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html")
    if (request.url === "/set") response.setHeader("set-cookie", "desk=signed-in; Max-Age=86400; Path=/")
    response.end("<title>Desk test page</title><button>Press</button>")
  })
  await new Promise((resolve) => page.listen(0, "127.0.0.1", resolve))
  return { root, tmp, env, url: `http://127.0.0.1:${page.address().port}`, page }
}

test("real: fresh goto opens a file: fixture and snapshot reads it", { skip: real, timeout: 300000 }, async () => {
  const { root, tmp, env, page } = await realSetup()
  const fixture = path.join(root, "fixture.html")
  fs.writeFileSync(fixture, "<title>File fixture</title><button>Local press</button>")
  const controller = web.createController({ env, tmpDir: tmp })
  try {
    const { contextId } = json(await controller.call("browser_context", { action: "open", browser: "fresh" }))
    const goto = await controller.call("browser_command", { contextId, args: ["goto", pathToFileURL(fixture).href] })
    assert.equal(goto.isError, false, text(goto))
    const snapshot = await controller.call("browser_command", { contextId, args: ["snapshot"] })
    assert.match(text(snapshot), /button "Local press" \[ref=e\d+\]/u)
    await controller.call("browser_context", { action: "close", contextId })
  } finally {
    await controller.closeAll()
    page.closeAllConnections()
    page.close()
  }
})

// Neither Desk nor the driver leaves the link in a file. The browser's own profile holds the page's script, so it is not read.
function notInFiles(tmp, env) {
  const wrote = []
  let files = 0
  const read = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name)
      if (entry.isDirectory() && entry.name !== "profile" && !entry.name.startsWith("playwright-core-")) read(file)
      else if (entry.isFile() && ++files && fs.readFileSync(file).includes("SECRET_QUERY")) wrote.push(`${entry.name}: ${fs.readFileSync(file, "utf8").slice(0, 500)}`)
    }
  }
  read(tmp)
  read(env.DESK_BROWSER_STATE_DIR)
  assert.ok(files > 2, "the driver's own files were read")
  assert.deepEqual(wrote, [])
}

test("real: fresh reports a page's own app launch and hands it to the opener only when asked", { skip: real, timeout: 300000 }, async (t) => {
  const { tmp, env, url, page } = await realSetup()
  page.removeAllListeners("request")
  page.on("request", (request, response) => {
    response.setHeader("content-type", "text/html")
    const link = `location.href = "zoomus://zoom.us/join?confno=SECRET_QUERY"`
    response.end(request.url === "/opener" ? `<title>Opener</title><button onclick="window.open('/app')">Now</button><button onclick="window.open('/soon')">Soon</button><button onclick="window.open('zoomus://zoom.us/join?confno=SECRET_QUERY')">Bare</button><button onclick="const tab = window.open(''); tab.location = 'zoomus://zoom.us/join?confno=SECRET_QUERY'">Blank</button>` : /^\/(?:app|soon)$/u.test(request.url) ? `<title>Join</title><button>Join from browser</button><script>${request.url === "/app" ? link : `setTimeout(() => { ${link} }, 1000)`}</script>` : "<title>Other</title>")
  })
  const opened = []
  const openerSpawn = (file, args) => {
    opened.push(args.at(-1))
    const child = Object.assign(new EventEmitter(), { unref() {} })
    setImmediate(() => child.emit("exit", 0))
    return child
  }
  const controller = web.createController({ env, tmpDir: tmp, openerSpawn })
  try {
    let { contextId } = json(await controller.call("browser_context", { action: "open", browser: "fresh" }))
    const run = async (...args) => text(await controller.call("browser_command", { contextId, args }))
    let told = await run("goto", `${url}/app`)
    for (let tries = 0; tries < 10 && !/held back/u.test(told); tries++) told += await run("snapshot")
    assert.match(told, /held back an attempt by 127\.0\.0\.1 to open an app \(zoomus:\).*run \["open-app"\]/u)
    assert.equal(told.includes("SECRET_QUERY"), false)
    assert.deepEqual(opened, [])
    assert.match(await run("open-app"), /handed the zoomus: link from 127\.0\.0\.1 to /u)
    assert.deepEqual(opened, ["zoomus://zoom.us/join?confno=SECRET_QUERY"])
    await run("goto", `${url}/other`)
    assert.match(await run("open-app"), /Nothing was opened/u)
    assert.equal(opened.length, 1)

    notInFiles(tmp, env)

    // A tab the page itself opens is watched too: one that launches at once, one that launches later, a blank one the page
    // then points at the link, and one opened on the link itself, which the driver never lists.
    contextId = json(await controller.call("browser_context", { action: "open", browser: "fresh" })).contextId
    for (const [index, name] of ["Now", "Soon", "Blank", "Bare"].entries()) {
      await run("goto", `${url}/opener`)
      const opener = await run("snapshot")
      let popup = await run("click", new RegExp(`button "${name}" \\[ref=(\\w+)\\]`, "u").exec(opener)[1])
      for (let tries = 0; tries < 10 && !/held back/u.test(popup); tries++) popup += await run("tab-list")
      assert.match(popup, /held back an attempt by 127\.0\.0\.1 to open an app \(zoomus:\)/u, `${name}: ${popup}`)
      const elsewhere = /in another tab\./u.test(popup)
      t.diagnostic(`${name}: ${elsewhere ? "waits in the new tab" : "waits in the tab that opened it"}`)
      if (elsewhere) popup = await run("tab-select", "1")
      if (name === "Now" || name === "Soon") assert.match(popup, /The page offers a web option, the button "Join from browser"\..*run \["open-app"\]/u, `${name}: ${popup}`)
      assert.match(await run("open-app"), /handed the zoomus: link from 127\.0\.0\.1/u, `${name}: ${popup}`)
      assert.equal(opened.length, index + 2)
      if (/- 1: /u.test(await run("tab-list"))) await run("tab-close", "1")
    }

    notInFiles(tmp, env)
  } finally {
    await controller.closeAll()
    page.closeAllConnections()
    page.close()
  }
})

test("real: fresh opens headless, loads a page, closes and its folder is gone", { skip: real, timeout: 300000 }, async () => {
  const { tmp, env, url, page } = await realSetup()
  const controller = web.createController({ env, tmpDir: tmp })
  try {
    const opened = await controller.call("browser_context", { action: "open", browser: "fresh" })
    assert.equal(opened.isError, false, text(opened))
    const { contextId } = json(opened)
    const goto = await controller.call("browser_command", { contextId, args: ["goto", url] })
    assert.match(text(goto), /Desk test page/u)
    const snapshot = await controller.call("browser_command", { contextId, args: ["snapshot"] })
    assert.match(text(snapshot), /button "Press" \[ref=e\d+\]/u)
    const processes = await realProcesses(tmp, contextId)
    await controller.call("browser_context", { action: "close", contextId })
    assert.equal(fs.existsSync(path.join(tmp, `desk-browser-${contextId}`)), false)
    assert.deepEqual(await stillRunning(processes), [], "the daemon and the browser are gone after close")

    // Server exit ends a context's processes too.
    const second = json(await controller.call("browser_context", { action: "open", browser: "fresh" })).contextId
    const secondProcesses = await realProcesses(tmp, second)
    await controller.closeAll()
    assert.deepEqual(await stillRunning(secondProcesses), [], "closeAll ends the daemon and the browser")
  } finally {
    await controller.closeAll()
    page.closeAllConnections()
    page.close()
  }
})

test("real: Linux can click Join from browser once after an app link and on the next page (#3493)", { skip: real || process.platform !== "linux", timeout: 300000 }, async (t) => {
  const { root, tmp, env, url, page } = await realSetup()
  t.after(() => {
    page.closeAllConnections()
    page.close()
  })
  const profile = path.join(root, "empty-profile")
  fs.mkdirSync(path.join(profile, "Default"), { recursive: true })
  fs.writeFileSync(path.join(profile, "Local State"), JSON.stringify({ profile: { last_used: "Default" } }))
  fs.writeFileSync(path.join(profile, "Default", "Preferences"), "{}")
  // Even on regression, the synthetic scheme has no handler and cannot reach the desktop.
  const bin = path.join(root, "bin")
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, "xdg-settings"), "#!/bin/sh\nexit 1\n", { mode: 0o700 })
  fs.writeFileSync(path.join(bin, "xdg-open"), '#!/bin/sh\necho refused >> "$DESK_BROWSER_STATE_DIR/opened"\nexit 1\n', { mode: 0o700 })
  env.PATH = bin + path.delimiter + env.PATH
  const joined = []
  page.removeAllListeners("request")
  page.on("request", (request, response) => {
    response.setHeader("content-type", "text/html")
    if (request.url.startsWith("/joined/")) {
      joined.push(request.url)
      return response.end("<title>Joined</title>")
    }
    response.end(`<title>Meeting</title><button>Join from browser</button><script>
      let count = 0
      document.querySelector("button").onclick = event => {
        document.title = "Clicked " + (++count) + " trusted: " + event.isTrusted
        window.open("/joined" + location.pathname)
      }
      if (location.pathname === "/launch") onload = () => setTimeout(() => { location.href = "desk-unhandled-test://invalid/join" }, 0)
    </script>`)
  })
  const controller = web.createController({ env, tmpDir: tmp, profileRoots: { chrome: profile, msedge: profile } })
  try {
    for (const browser of ["fresh", "mine"]) {
      const open = () => controller.call("browser_context", { action: "open", browser })
      const first = await open()
      // The test runner's --import can prompt a note before opening the empty profile.
      const { contextId } = json(first.structuredContent?.code === "browser_debugging_on" ? await open() : first)
      const run = async (...args) => {
        const reply = await controller.call("browser_command", { contextId, args })
        assert.equal(reply.isError, false, text(reply))
        return text(reply)
      }
      for (const route of ["/launch", "/next"]) {
        let loaded = await run("goto", url + route)
        if (route === "/next") {
          const snapshot = await run("snapshot")
          const ref = /button(?: "Join from browser")? \[ref=(\w+)\]/u.exec(snapshot)
          assert.ok(ref, snapshot)
          await run("click", ref[1])
        } else if (browser === "mine") {
          // mine follows the web option itself. Never repeat that click.
          const launch = JSON.parse(loaded).appLaunch
          assert.deepEqual(launch?.refused, ["desk-unhandled-test"])
          assert.equal(launch.how, "followed")
        } else {
          for (let tries = 0; tries < 10 && !/held back/u.test(loaded); tries++) loaded += await run("snapshot")
          const ref = /click it with \["click","(\w+)"\]/u.exec(loaded)
          assert.ok(ref, loaded)
          await run("click", ref[1])
        }
        assert.match(await run("snapshot"), /Clicked 1 trusted: true/u, `${browser} ${route}: expected one trusted click`)
        for (let tries = 0; !joined.length && tries < 50; tries++) await new Promise((resolve) => setTimeout(resolve, 50))
        assert.deepEqual(joined, ["/joined" + route], `${browser} ${route}: the new tab reached the server once`)
        joined.length = 0
        // The server can be asked for the page before the browser lists its tab.
        const listed = /- 1: |"index":1\b/u
        let tabs = await run("tab-list")
        for (let tries = 0; !listed.test(tabs) && tries < 50; tries++) {
          await new Promise((resolve) => setTimeout(resolve, 50))
          tabs = await run("tab-list")
        }
        assert.match(tabs, listed, `${browser} ${route}: the new tab is listed`)
        await run("tab-close", "1")
      }
      json(await controller.call("browser_context", { action: "close", contextId }))
    }
    assert.equal(fs.existsSync(path.join(env.DESK_BROWSER_STATE_DIR, "opened")), false)
  } finally {
    await controller.closeAll()
  }
})

test("a browser nobody has used for the idle time is closed, and the next command reopens it on the page it was on", async () => {
  const { options, calls } = await setup()
  const controller = web.createController({ ...options, idleMs: 0 })
  const opened = JSON.parse(text(await controller.call("browser_context", { action: "open" })))
  const contextId = opened.contextId
  const record = controller.settings.contexts[contextId]
  controller.settings.idleMs = 60000
  await controller.releaseIdle()
  assert.ok(controller.settings.contexts[contextId], "a browser just used stays open")
  const went = await controller.call("browser_command", { contextId, args: ["goto", "https://example.test/page"] })
  assert.equal(went.isError, false, text(went))
  record.lastUsed = Date.now() - 120000
  record.busy = 1
  await controller.releaseIdle()
  assert.ok(controller.settings.contexts[contextId], "a browser with a command running stays open")
  record.busy = 0
  await controller.releaseIdle()
  assert.equal(controller.settings.contexts[contextId], undefined, "an idle browser is closed")
  const before = calls().length
  const after = await controller.call("browser_command", { contextId, args: ["snapshot"] })
  assert.equal(after.isError, false, text(after))
  assert.match(after.content.at(-1).text, /reopened this browser.*1 minutes unused.*went back to https:\/\/example\.test\/page/u)
  const reopened = calls().slice(before).map((call) => JSON.stringify(call))
  assert.ok(reopened.some((call) => call.includes("https://example.test/page")), "it went back to the last page")
  assert.equal(Object.keys(controller.settings.contexts).length, 1, "one browser is open again")
  const plain = await controller.call("browser_command", { contextId, args: ["snapshot"] })
  assert.equal(plain.content.length, 1, "the note is only on the call that reopened it")
  const closed = await controller.call("browser_context", { action: "close", contextId })
  assert.equal(closed.isError, false, text(closed))
  assert.equal(Object.keys(controller.settings.contexts).length, 0)
})

test("a browser that cannot be reopened after an idle close says why, and the next command tries again", async () => {
  const { options } = await setup()
  const controller = web.createController({ ...options, idleMs: 60000 })
  const { contextId } = JSON.parse(text(await controller.call("browser_context", { action: "open" })))
  controller.settings.contexts[contextId].lastUsed = Date.now() - 120000
  await controller.releaseIdle()
  options.env.FAKE_CLI_MODE = "open-fail"
  const failed = await controller.call("browser_command", { contextId, args: ["snapshot"] })
  assert.equal(failed.isError, true)
  options.env.FAKE_CLI_MODE = ""
  const again = await controller.call("browser_command", { contextId, args: ["snapshot"] })
  assert.equal(again.isError, false, text(again))
  assert.match(again.content.at(-1).text, /reopened this browser/u)
  await controller.closeAll()
})

async function idleOut(controller) {
  for (const record of Object.values(controller.settings.contexts)) record.lastUsed = 0
  await controller.releaseIdle()
}

test("what mine's agent was told and went ahead with outlives an idle close", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  const url = "https://github.com/logout"
  let answers = []
  native.page.goto = async () => {
    native.browserCdp.emit("Fetch.requestPaused", { requestId: "r", request: { url } })
    answers.push(native.calls.filter((call) => call[2]?.requestId === "r").at(-1)[1])
    if (answers.at(-1) === "Fetch.failRequest") throw new Error("net::ERR_ABORTED")
  }
  let active = false
  const controller = web.createController({ ...options, idleMs: 0, authDriver: native.driver, runtimeStateReader: () => ({ execArgv: [], inspectorActive: active }) })
  const { contextId } = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  controller.settings.idleMs = 60000
  const run = (args) => controller.call("browser_command", { contextId, args })
  // Told, then closed for sitting unused: the same command again still goes ahead.
  assert.equal((await run(["goto", url])).structuredContent.code, "auth_github_session_protected")
  await idleOut(controller)
  assert.equal((await run(["goto", url])).isError, false)
  assert.deepEqual(answers, ["Fetch.failRequest", "Fetch.continueRequest"])
  // Debugging that came on while the browser was closed is told before it reopens, and once.
  await idleOut(controller)
  active = true
  assert.equal((await run(["snapshot"])).structuredContent.code, "browser_debugging_on")
  assert.equal((await run(["snapshot"])).isError, false)
  await idleOut(controller)
  assert.equal((await run(["snapshot"])).isError, false)
  await controller.closeAll()
})

test("a page that asks for a GitHub session address on idle reopen says so in the reply that reopened it", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  let expired = false
  native.page.goto = async () => {
    if (expired) { native.browserCdp.emit("Fetch.requestPaused", { requestId: "r", request: { url: "https://github.com/orgs/example/sso" } }); throw new Error("net::ERR_ABORTED") }
  }
  const controller = web.createController({ ...options, idleMs: 0, authDriver: native.driver })
  const { contextId } = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  await controller.call("browser_command", { contextId, args: ["goto", "https://github.com/example/app"] })
  await idleOut(controller)
  expired = true
  const reply = await controller.call("browser_command", { contextId, args: ["snapshot"] })
  assert.equal(reply.isError, false, text(reply))
  assert.match(reply.content.at(-1).text, /reopened this browser.*Going back to that page: .*Held back: https:\/\/github\.com\/orgs\/example\/sso\./u)
  await controller.closeAll()
})

test("going back to a page on idle reopen passes on a GitHub note its successful goto carries", async (t) => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  const controller = web.createController({ ...options, idleMs: 0, authDriver: native.driver })
  const { contextId } = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  await controller.call("browser_command", { contextId, args: ["goto", "https://github.com/example/app"] })
  await idleOut(controller)
  // The page asks once the goto and its read have succeeded, while Desk looks for an app launch: no command is refused for it.
  const launch = require(path.join(repoRoot, "plugins", "desk", "mcp", "web-launch.cjs"))
  const { webOptionIn } = launch
  launch.webOptionIn = (tree) => {
    launch.webOptionIn = webOptionIn
    native.browserCdp.emit("Fetch.requestPaused", { requestId: "r", request: { url: "https://github.com/login" } })
    return webOptionIn(tree)
  }
  t.after(() => { launch.webOptionIn = webOptionIn })
  const reply = await controller.call("browser_command", { contextId, args: ["snapshot"] })
  assert.match(reply.content.at(-1).text, /reopened this browser.*Going back to that page: .*Held back: https:\/\/github\.com\/login\./u)
  await controller.closeAll()
})

test("a timeout that a held GitHub request caused does not loop: the same contextId reopens the browser with the note already told", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  const answers = []
  native.page.evaluateHandle = async () => ({ dispose: async () => {} })
  native.page.evaluate = () => {
    native.browserCdp.emit("Fetch.requestPaused", { requestId: "r", request: { url: "https://github.com/login" } })
    answers.push(native.calls.filter((call) => call[2]?.requestId === "r").at(-1)[1])
    return answers.at(-1) === "Fetch.failRequest" ? new Promise((_, reject) => { closed = reject }) : Promise.resolve("went")
  }
  // As in Playwright, closing the context ends a script that was still waiting.
  let closed = () => {}
  const close = native.context.close
  native.context.close = async () => { closed(new Error("Target closed")); return close() }
  const controller = web.createController({ ...options, idleMs: 0, commandMs: 400, authDriver: native.driver })
  const { contextId } = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  const run = () => controller.call("browser_command", { contextId, args: ["eval", "() => 1"] })
  const timedOut = await run()
  assert.equal(timedOut.structuredContent.code, "auth_timeout")
  assert.match(text(timedOut), /this context was closed.*Held back: https:\/\/github\.com\/login\./u)
  assert.match(timedOut.content.at(-1).text, /^Send the next command with this same contextId/u)
  const again = await run()
  assert.equal(again.isError, false, text(again))
  assert.match(again.content.at(-1).text, /which had been closed after a command ran out of time/u)
  assert.deepEqual(answers, ["Fetch.failRequest", "Fetch.continueRequest"])
  await controller.closeAll()
})

test("a page that does not load on idle reopen adds nothing to the note, and the command still answers", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  const controller = web.createController({ ...options, idleMs: 0, authDriver: native.driver })
  const { contextId } = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  await controller.call("browser_command", { contextId, args: ["goto", "https://app.example.test/work"] })
  await idleOut(controller)
  native.page.goto = async () => { throw new Error("net::ERR_NAME_NOT_RESOLVED") }
  const reply = await controller.call("browser_command", { contextId, args: ["snapshot"] })
  assert.equal(reply.isError, false, text(reply))
  assert.match(reply.content.at(-1).text, /reopened this browser.*was not kept\.$/u)
  await controller.closeAll()
})

test("a timeout that a held GitHub request caused offers no reopening while its browser could not be closed", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  let end
  native.page.evaluateHandle = async () => ({ dispose: async () => {} })
  // The script goes on after its context closes, so the cleanup cannot be confirmed.
  native.page.evaluate = () => {
    native.browserCdp.emit("Fetch.requestPaused", { requestId: "r", request: { url: "https://github.com/login" } })
    return new Promise((resolve) => { end = resolve })
  }
  const controller = web.createController({ ...options, idleMs: 0, commandMs: 400, authDriver: native.driver })
  const { contextId } = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
  const timedOut = await controller.call("browser_command", { contextId, args: ["eval", "() => 1"] })
  assert.equal(timedOut.structuredContent.code, "auth_timeout")
  assert.match(text(timedOut), /Held back: https:\/\/github\.com\/login\./u)
  assert.equal(timedOut.content.some((part) => /same contextId/u.test(part.text)), false)
  end("done")
  await controller.closeAll()
})

test("a script changing HOME for its app during a Mac open can't change the browser HOME after the check", async () => {
  const { options, root, cliDir } = await setup({ platform: "darwin" })
  const appHome = path.join(root, "app-home")
  fs.writeFileSync(path.join(cliDir, "cli.js"), `
    const fs = require("node:fs")
    if (process.argv.includes("open")) {
      const browser = JSON.parse(fs.readFileSync("config.json", "utf8")).browser
      if (process.env.HOME !== ${JSON.stringify(root)} || fs.readdirSync(browser.userDataDir).length) {
        process.stderr.write("The launch did not use the checked HOME and a fresh profile.")
        process.exitCode = 1
      }
    }
  `)
  const controller = web.createController(options)
  try {
    const opening = controller.call("browser_context", { action: "open", browser: "fresh" })
    queueMicrotask(() => { options.env.HOME = appHome })
    const result = await opening
    assert.equal(result.isError, false, text(result))
    assert.equal(options.env.HOME, appHome)
  } finally { await controller.closeAll() }
})

test("a fresh browser started again with browser_command checks its current Mac HOME before the CLI runs", async () => {
  const { options, root, calls } = await setup({ platform: "darwin" })
  const controller = web.createController(options)
  try {
    const { contextId } = json(await controller.call("browser_context", { action: "open" }))
    const command = (...args) => controller.call("browser_command", { contextId, args })
    assert.equal((await command("close")).isError, false)
    options.env.HOME = path.join(root, "app-home")
    const before = calls().length
    const reopen = () => command("--json", "open", "--config=config.json")
    const first = await reopen()
    assert.equal(calls().length, before, "the CLI must not start before the agent sees the Keychain warning")
    assert.equal(first.structuredContent.code, "browser_home_unsafe")
    assert.match(text(first), /normal HOME/u)
    assert.equal((await reopen()).isError, false, "the same call after the warning keeps the existing choice")
    assert.equal(calls().length, before + 1)
    await idleOut(controller)
    assert.equal((await command("snapshot")).isError, false, "a successful restart keeps the choice after idle close")
  } finally { await controller.closeAll() }
})

test("an unanswered Mac restart warning expires before another open", async () => {
  const { options, root, calls } = await setup({ platform: "darwin" })
  const controller = web.createController({ ...options, idleMs: 0 })
  const now = Date.now
  try {
    const { contextId } = json(await controller.call("browser_context", { action: "open" }))
    const command = (name) => controller.call("browser_command", { contextId, args: [name] })
    options.env.HOME = path.join(root, "app-home")
    const starts = openCount(calls)
    assert.equal((await command("open")).structuredContent?.code, "browser_home_unsafe")
    Date.now = () => now() + 601000
    const stale = await command("open")
    assert.equal(openCount(calls), starts, "a stale warning must not start the CLI")
    assert.equal(stale.structuredContent?.code, "browser_home_unsafe")
  } finally { Date.now = now; await controller.closeAll() }
})

for (const outcome of ["abandoned", "failed", "safe"]) {
  test(`Mac restart (${outcome}) doesn't acknowledge a later unsafe idle launch`, async () => {
    const { options, root, calls } = await setup({ platform: "darwin" })
    const controller = web.createController({ ...options, idleMs: 0 })
    try {
      const { contextId } = json(await controller.call("browser_context", { action: "open" }))
      const command = (name) => controller.call("browser_command", { contextId, args: [name] })
      options.env.HOME = path.join(root, "app-home")
      assert.equal((await command("open")).structuredContent?.code, "browser_home_unsafe")
      if (outcome === "failed") {
        options.env.FAKE_CLI_MODE = "open-fail"
        assert.match(text(await command("open")), /Browser failed/u)
        options.env.FAKE_CLI_MODE = ""
      } else if (outcome === "safe") {
        options.env.HOME = root
        assert.equal((await command("open")).isError, false)
        options.env.HOME = path.join(root, "app-home")
      }
      await idleOut(controller)
      const before = calls().length
      const snapshot = await command("snapshot")
      assert.equal(calls().length, before, "an unrelated snapshot must not start the CLI")
      assert.equal(snapshot.structuredContent?.code, "browser_home_unsafe")
    } finally { await controller.closeAll() }
  })
}

test("a command reopening mine after an idle close warns before starting the driver under a changed Mac HOME", async () => {
  const { options, root, profiles } = await setup({ platform: "darwin" })
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  const controller = web.createController({ ...options, authDriver: native.driver, idleMs: 0 })
  try {
    const { contextId } = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
    await idleOut(controller)
    const before = native.calls.length
    options.env.HOME = path.join(root, "app-home")
    const reply = await controller.call("browser_command", { contextId, args: ["snapshot"] })
    assert.equal(reply.structuredContent?.code, "browser_home_unsafe")
    assert.equal(native.calls.length, before)
  } finally { await controller.closeAll() }
})

test("a HOME that lost its keychain folder is told on idle reopen, and the same command again reopens the browser", async () => {
  const { options, root, calls } = await setup({ platform: "darwin" })
  let discoveries = 0
  const controller = web.createController({ ...options, idleMs: 0, exists(file) { discoveries++; return onlyEdge(file) } })
  const { contextId } = json(await controller.call("browser_context", { action: "open" }))
  controller.settings.contexts[contextId].lastUsed = 0
  await controller.releaseIdle()
  const before = [discoveries, calls().length]
  options.env.HOME = path.join(root, "app-home")
  const snapshot = () => controller.call("browser_command", { contextId, args: ["snapshot"] })
  const told = await snapshot()
  assert.equal(told.structuredContent.code, "browser_home_unsafe")
  assert.deepEqual([discoveries, calls().length], before)
  const retried = await snapshot()
  assert.equal(retried.isError, false)
  assert.match(retried.content.at(-1).text, /reopened this browser/u)
  await idleOut(controller)
  assert.equal((await snapshot()).isError, false, "the go-ahead lasts for this browser, reopened or not")
  await controller.closeAll()
})

test("the idle time reads DESK_WEB_IDLE_MS, and an unreadable value keeps the default", async () => {
  const { options } = await setup()
  assert.equal(web.createController({ ...options, idleMs: "abc" }).settings.idleMs, 300000)
  assert.equal(web.createController({ ...options, idleMs: "" }).settings.idleMs, 300000)
  assert.equal(web.createController({ ...options, idleMs: "0" }).settings.idleMs, 0)
})

test("commands sent together to an idle-closed browser reopen it once, and closing an idle-closed browser just forgets it", async () => {
  const { options, calls } = await setup()
  const controller = web.createController({ ...options, idleMs: 60000 })
  const { contextId } = JSON.parse(text(await controller.call("browser_context", { action: "open" })))
  controller.settings.contexts[contextId].lastUsed = Date.now() - 120000
  await controller.releaseIdle()
  const opens = () => calls().filter((call) => JSON.stringify(call).includes("open")).length
  const before = opens()
  const [one, two] = await Promise.all([1, 2].map(() => controller.call("browser_command", { contextId, args: ["snapshot"] })))
  assert.equal(one.isError, false, text(one))
  assert.equal(two.isError, false, text(two))
  assert.equal(opens() - before, 1, "one reopen served both")
  controller.settings.contexts[controller.settings.aliases[contextId]].lastUsed = Date.now() - 120000
  await controller.releaseIdle()
  const closed = await controller.call("browser_context", { action: "close", contextId })
  assert.equal(closed.isError, false, text(closed))
  assert.deepEqual(Object.keys(controller.settings.idleClosed), [], "nothing is left to reopen")
})

test("a mine browser is closed when idle, and one still opening is left alone", async () => {
  const { options, profiles } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  const controller = web.createController({ ...options, authDriver: native.driver, idleMs: 60000 })
  const { contextId } = JSON.parse(text(await controller.call("browser_context", { action: "open", browser: "mine" })))
  const record = controller.settings.contexts[contextId]
  record.lastUsed = Date.now() - 120000
  const adapter = record.adapter
  record.adapter = undefined
  await controller.releaseIdle()
  assert.ok(controller.settings.contexts[contextId], "a mine browser without its handle yet is left alone")
  record.adapter = { close: () => Promise.reject(new Error("stuck")) }
  await controller.releaseIdle()
  assert.ok(controller.settings.contexts[contextId], "a browser that will not close stays, to be tried again")
  record.adapter = adapter
  await controller.releaseIdle()
  assert.equal(controller.settings.contexts[contextId], undefined)
  assert.equal(native.calls.filter((call) => call[0] === "context.close").length, 1)
})

test("a fresh browser still being started is left alone by the idle release", async () => {
  const { options } = await setup()
  const controller = web.createController({ ...options, idleMs: 60000 })
  const { contextId } = JSON.parse(text(await controller.call("browser_context", { action: "open" })))
  const record = controller.settings.contexts[contextId]
  record.lastUsed = Date.now() - 120000
  const owner = path.join(options.tmpDir, `desk-browser-${contextId}`, "owner.json")
  fs.renameSync(owner, `${owner}.hold`)
  await controller.releaseIdle()
  assert.ok(controller.settings.contexts[contextId], "no owner file yet means it is still opening")
  fs.renameSync(`${owner}.hold`, owner)
  await controller.closeAll()
})

test("a reopened browser still answers when it cannot go back to the last page", async () => {
  const { options } = await setup()
  const controller = web.createController({ ...options, idleMs: 60000 })
  const { contextId } = JSON.parse(text(await controller.call("browser_context", { action: "open" })))
  controller.settings.contexts[contextId].lastUsed = Date.now() - 120000
  await controller.releaseIdle()
  controller.settings.idleClosed[contextId].url = "--help"
  const reply = await controller.call("browser_command", { contextId, args: ["snapshot"] })
  assert.equal(reply.isError, false, text(reply))
  await controller.closeAll()
})

test("copyProfile copies SQLite Cookies with its WAL/SHM companions before transcoding and checkpoints WAL-resident cookies (#1853)", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const { root } = await setup()
  const source = path.join(root, "src-wal")
  makeProfile(source)
  const cookiesFile = path.join(source, "Profile 1", "Network", "Cookies")
  fs.rmSync(cookiesFile)
  const key = crypto.pbkdf2Sync("test-safe-storage-secret", "saltysalt", 1003, 16, "sha1")
  const encrypt = (host, plain) => {
    const digest = crypto.createHash("sha256").update(host).digest()
    const cipher = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20))
    return Buffer.concat([Buffer.from("v10"), cipher.update(Buffer.concat([digest, Buffer.from(plain, "utf8")])), cipher.final()])
  }
  const db = new DatabaseSync(cookiesFile)
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB);")
    db.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?)").run(".github.com", "user_session", "", encrypt(".github.com", "gh-live-wal-session"))
    assert.ok(fs.existsSync(`${cookiesFile}-wal`), "uncheckpointed GitHub session cookie sits in Cookies-wal")

    // The cookie still in the -wal file is listed and folded into Cookies, with no stale -wal remaining.
    const copied = await onMac(() => web.copyProfile(source, path.join(root, "dest-wal-key"), "Microsoft Edge"))
    assert.equal(copied.uninspectedCookies, undefined)
    const dstCookies = path.join(root, "dest-wal-key", "Profile 1", "Network", "Cookies")
    assert.equal(fs.existsSync(`${dstCookies}-wal`), false, "WAL is folded into Cookies once Desk has listed it")
    const verify = new DatabaseSync(dstCookies)
    try {
      const rows = verify.prepare("SELECT host_key, name, value, length(encrypted_value) AS enc FROM cookies").all()
      assert.equal(rows.length, 1)
      assert.equal(rows[0].name, "user_session")
      assert.ok(rows[0].enc > 0, "the value stays encrypted")
    } finally {
      verify.close()
    }

    assert.deepEqual(copied.encryptedCookies.map((row) => ({ ...row })), [{ domain: ".github.com", name: "user_session" }])

    // Concurrent mid-copy mutation that settles on retry succeeds cleanly.
    let calls = 0
    const retryOk = web.copyProfile(source, path.join(root, "dest-wal-retry"), "Microsoft Edge", {
      statGroup: () => (++calls === 2 ? "changed-once" : "stable"),
    })
    assert.equal(retryOk.uninspectedCookies, undefined)

    // Persistent mid-copy mutation across all retries reports uninspectedCookies honestly.
    let tick = 0
    const torn = web.copyProfile(source, path.join(root, "dest-wal-torn"), "Microsoft Edge", {
      statGroup: () => `tick-${++tick}`,
    })
    assert.equal(torn.uninspectedCookies, 1)

    // Torn snapshot is reported on Linux/Windows too, not only macOS.
    const platformDesc = Object.getOwnPropertyDescriptor(process, "platform")
    Object.defineProperty(process, "platform", { value: "linux" })
    let linuxTick = 0
    let linuxTorn
    try {
      linuxTorn = web.copyProfile(source, path.join(root, "dest-wal-torn-linux"), "Microsoft Edge", {
        statGroup: () => `linux-${++linuxTick}`,
      })
    } finally { Object.defineProperty(process, "platform", platformDesc) }
    assert.equal(linuxTorn.uninspectedCookies, 1)
    assert.equal(linuxTorn.missingCookies, undefined)
  } finally {
    db.close()
  }
})

test("copyProfile discards a stale copied -shm index before WAL cookie recovery and retries mid-read cookie writes (#1853)", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const { root } = await setup()
  const key = crypto.pbkdf2Sync("test-safe-storage-secret", "saltysalt", 1003, 16, "sha1")
  const encrypt = (host, plain) => {
    const digest = crypto.createHash("sha256").update(host).digest()
    const cipher = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20))
    return Buffer.concat([Buffer.from("v10"), cipher.update(Buffer.concat([digest, Buffer.from(plain, "utf8")])), cipher.final()])
  }

  // Corrupt -shm alongside valid Cookies + Cookies-wal: discarding copied -shm forces clean WAL recovery.
  const shmSource = path.join(root, "src-corrupt-shm")
  makeProfile(shmSource)
  const shmCookies = path.join(shmSource, "Profile 1", "Network", "Cookies")
  fs.rmSync(shmCookies)
  const shmDb = new DatabaseSync(shmCookies)
  try {
    shmDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB);")
    shmDb.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?)").run(".github.com", "user_session", "", encrypt(".github.com", "gh-shm-recovered"))
    const walBytes = fs.readFileSync(`${shmCookies}-wal`)
    const dbBytes = fs.readFileSync(shmCookies)
    const staged = path.join(root, "src-staged-shm")
    makeProfile(staged)
    fs.writeFileSync(path.join(staged, "Profile 1", "Network", "Cookies"), dbBytes)
    fs.writeFileSync(path.join(staged, "Profile 1", "Network", "Cookies-wal"), walBytes)
    fs.writeFileSync(path.join(staged, "Profile 1", "Network", "Cookies-shm"), Buffer.alloc(32768, 0xff))
    const dest = path.join(root, "dest-staged-shm")
    const copied = await onMac(() => web.copyProfile(staged, dest, "Microsoft Edge"))
    assert.equal(copied.uninspectedCookies, undefined)
    const check = new DatabaseSync(path.join(dest, "Profile 1", "Network", "Cookies"))
    try {
      const row = check.prepare("SELECT value, length(encrypted_value) AS enc FROM cookies").get()
      assert.ok(row.enc > 0, "the cookie in the -wal file is recovered, still encrypted")
    } finally { check.close() }
  } finally { shmDb.close() }

  // Mid-read size or mtime change on Cookies retries cleanly; persistent mid-read write reports uninspectedCookies.
  const writeSource = path.join(root, "src-midread")
  makeProfile(writeSource)
  const writeCookies = path.join(writeSource, "Profile 1", "Network", "Cookies")
  fs.rmSync(writeCookies)
  const writeDb = new DatabaseSync(writeCookies)
  writeDb.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB);")
  writeDb.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?)").run(".github.com", "user_session", "", encrypt(".github.com", "gh-retried"))
  writeDb.close()

  for (const field of ["size", "mtimeNs"]) {
    const origOpen = fs.openSync
    const origFstat = fs.fstatSync
    let cookieFd = -1
    let fstatCalls = 0
    fs.openSync = (file, ...args) => {
      const fd = origOpen(file, ...args)
      if (String(file) === writeCookies) cookieFd = fd
      return fd
    }
    fs.fstatSync = (fd, ...args) => {
      const stat = origFstat(fd, ...args)
      if (fd === cookieFd && ++fstatCalls === 2) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { [field]: stat[field] + 1n })
      }
      return stat
    }
    try {
      const ok = web.copyProfile(writeSource, path.join(root, `dest-midread-${field}`), "Microsoft Edge")
      assert.equal(ok.uninspectedCookies, undefined)
    } finally {
      fs.openSync = origOpen
      fs.fstatSync = origFstat
    }
  }

  // Persistent mid-read write across all retries reports uninspectedCookies without fabricating missingCookies.
  {
    const origOpen = fs.openSync
    const origFstat = fs.fstatSync
    let cookieFd = -1
    let afterCalls = 0
    fs.openSync = (file, ...args) => {
      const fd = origOpen(file, ...args)
      if (String(file) === writeCookies) { cookieFd = fd; afterCalls = 0 }
      return fd
    }
    fs.fstatSync = (fd, ...args) => {
      const stat = origFstat(fd, ...args)
      if (fd === cookieFd && ++afterCalls === 2) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: stat.size + 1n })
      }
      return stat
    }
    try {
      const stuck = web.copyProfile(writeSource, path.join(root, "dest-midread-stuck"), "Microsoft Edge")
      assert.equal(stuck.uninspectedCookies, 1)
      assert.equal(stuck.missingCookies, undefined)
    } finally {
      fs.openSync = origOpen
      fs.fstatSync = origFstat
    }
  }

  // Companion Cookies-journal unlinked mid-copy retries cleanly, while vanished main Cookies refuses with COPY_SOURCE_POLICY.
  const journalPath = `${writeCookies}-journal`
  fs.writeFileSync(journalPath, "synthetic-journal")
  {
    const origLstat = fs.lstatSync
    let vanishedOnce = false
    fs.lstatSync = (file, ...args) => {
      if (String(file) === journalPath && !vanishedOnce) {
        vanishedOnce = true
        fs.rmSync(journalPath, { force: true })
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
      }
      return origLstat(file, ...args)
    }
    try {
      const retried = web.copyProfile(writeSource, path.join(root, "dest-journal-vanished"), "Microsoft Edge")
      assert.equal(retried.uninspectedCookies, undefined)
    } finally { fs.lstatSync = origLstat }
  }
  {
    const origOpen = fs.openSync
    fs.openSync = (file, ...args) => {
      if (String(file) === writeCookies) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
      return origOpen(file, ...args)
    }
    try {
      assert.throws(() => web.copyProfile(writeSource, path.join(root, "dest-main-vanished"), "Microsoft Edge"), /COPY_SOURCE_POLICY/u)
    } finally { fs.openSync = origOpen }
  }
})

test("mine open warns COOKIES_MISSING and qualifies its note when the copied profile has no Cookies database (#1853)", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const { options, profiles, root } = await setup()
  const edge = path.join(profiles, "edge")
  makeProfile(edge)
  fs.rmSync(path.join(edge, "Profile 1", "Network", "Cookies"))
  const controller = web.createController(options)
  try {
    const opened = await controller.call("browser_context", { action: "open", browser: "mine" })
    assert.equal(opened.isError, false, text(opened))
    const reply = json(opened)
    assert.match(reply.sessionWarning, /^COOKIES_MISSING: No Cookies database was found in the copied profile, so sign-ins did not carry over\./u)
    assert.match(reply.note, /GitHub uses whatever account carried in the copied profile \(see sessionWarning/u)
    assert.doesNotMatch(reply.note, /switch_account/u)
    assert.doesNotMatch(reply.note, /GitHub uses the account already active in the copied profile;/u)

    // Clean SQLite Cookies database with zero unreadable cookies emits no sessionWarning on any platform.
    const cleanCookies = path.join(edge, "Profile 1", "Network", "Cookies")
    const db = new DatabaseSync(cleanCookies)
    db.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB)")
    db.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?)").run(".github.com", "logged_in", "yes", Buffer.alloc(0))
    db.close()
    const clean = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
    assert.equal(clean.sessionWarning, undefined)
    assert.match(clean.note, /GitHub uses the account already active in the copied profile; signing in or out, switching accounts or single sign-on on GitHub here can sign the person out/u)
    assert.doesNotMatch(clean.note, /switch_account/u)

    // Unopenable Cookies file on macOS reports COOKIES_NOT_INSPECTED through the controller on every platform.
    fs.writeFileSync(cleanCookies, "not a sqlite db")
    const platform = Object.getOwnPropertyDescriptor(process, "platform")
    Object.defineProperty(process, "platform", { value: "darwin" })
    let uninspected
    try { uninspected = json(await controller.call("browser_context", { action: "open", browser: "mine" })) } finally { Object.defineProperty(process, "platform", platform) }
    assert.match(uninspected.sessionWarning, /^COOKIES_NOT_INSPECTED: 1 copied cookie file\(s\)/u)
    assert.match(uninspected.note, /GitHub uses whatever account carried in the copied profile \(see sessionWarning/u)
    assert.doesNotMatch(uninspected.note, /switch_account/u)
  } finally { await controller.closeAll() }

  // Companion without main Cookies also reports missingCookies rather than clean zero unreadable cookies.
  const orphan = path.join(root, "orphan-wal")
  makeProfile(orphan)
  fs.rmSync(path.join(orphan, "Profile 1", "Network", "Cookies"))
  fs.writeFileSync(path.join(orphan, "Profile 1", "Network", "Cookies-wal"), "orphan-wal")
  const copied = web.copyProfile(orphan, path.join(root, "orphan-wal-dest"), "Microsoft Edge")
  assert.equal(copied.missingCookies, true)
  assert.equal(copied.uninspectedCookies, undefined)
})

test("json helper preserves the full producer error and raw text instead of hiding it behind JSON.parse (#2084)", () => {
  assert.throws(
    () => json({
      isError: true,
      structuredContent: { code: "browser_failure" },
      content: [{ type: "text", text: "The browser did not start: full diagnostic producer error" }],
    }),
    (error) => error.name === "AssertionError" &&
      error.message.includes("browser_failure") &&
      error.message.includes("The browser did not start: full diagnostic producer error"),
  )
  assert.throws(
    () => json({ isError: false, content: [{ type: "text", text: "plain non-json payload" }] }),
    (error) => error.name === "AssertionError" &&
      error.message.includes("expected JSON reply, got invalid JSON") &&
      error.message.includes("plain non-json payload"),
  )
})

test("fresh open bounds Playwright launch timeout, captures isolated daemon stderr and first-try details, and settles trapped timeouts (#2084)", async () => {
  // 1. config.json bounds Playwright's launchPersistentContext timeout inside the open budget so Chromium stderr surfaces before SIGTERM.
  const normal = await setup()
  const normalController = web.createController({ ...normal.options, openMs: 120000, firstOpenMs: 90000 })
  try {
    const opened = json(await normalController.call("browser_context", { action: "open", browser: "fresh" }))
    const config = JSON.parse(fs.readFileSync(path.join(normal.tmp, `desk-browser-${opened.contextId}`, "config.json"), "utf8"))
    assert.equal(config.browser.launchOptions.timeout, 85000)
  } finally { await normalController.closeAll() }

  // 2. Playwright's own TimeoutError during open counts as a stalled launch and retries once.
  const pwTimeout = await setup({ mode: "open-pw-timeout" })
  const pwController = web.createController({ ...pwTimeout.options, openMs: 30000, firstOpenMs: 15000, retryMinMs: 15000 })
  try {
    const opened = json(await pwController.call("browser_context", { action: "open", browser: "fresh" }))
    assert.equal(opened.retried, true)
    assert.equal(openCount(pwTimeout.calls), 2)
  } finally { await pwController.closeAll() }

  // 3. Isolated daemon stderr (desk.err) is retained when SIGTERM suppresses CLI output, across distinct retries, first-only details, and non-duplicated errors.
  const both = await setup({ mode: "open-daemon-err-both" })
  const bothRes = await web.createController({ ...both.options, openMs: 30000, firstOpenMs: 15000, retryMinMs: 15000 }).call("browser_context", { action: "open", browser: "fresh" })
  assert.equal(bothRes.isError, true)
  assert.match(text(bothRes), /Details: first try: TimeoutError: Timeout 450ms exceeded\.\nDAEMON_ERR_TRY_1; second try: DAEMON_ERR_TRY_2$/u)

  const slowRetry = (opts) => ({ ...opts, openMs: 2400, firstOpenMs: 1200, retryMinMs: 1200 })
  const firstOnly = await setup({ mode: "open-daemon-err-first-only" })
  const firstOnlyRes = await web.createController(slowRetry(firstOnly.options)).call("browser_context", { action: "open", browser: "fresh" })
  assert.equal(firstOnlyRes.isError, true)
  assert.match(text(firstOnlyRes), /Details: DAEMON_ERR_TRY_1$/u)

  const withStderr = await setup({ mode: "open-daemon-err-with-stderr" })
  const withStderrRes = await web.createController(withStderr.options).call("browser_context", { action: "open", browser: "fresh" })
  assert.equal(withStderrRes.isError, true)
  assert.match(text(withStderrRes), /Details: CLI_STDERR_LINE\nDAEMON_ERR_TRY_1$/u)

  const dup = await setup({ mode: "open-daemon-err-dup" })
  const dupRes = await web.createController(dup.options).call("browser_context", { action: "open", browser: "fresh" })
  assert.equal(dupRes.isError, true)
  assert.equal(text(dupRes), "The browser did not start. Try again, or use a fresh browser. Details: SAME_DAEMON_ERR")

  // 4. A CLI that traps SIGTERM and leaves a detached grandchild holding stdio pipes open still settles via SIGKILL + pipe destroy with its stderr retained.
  const trapped = await setup({ mode: "open-trapped-pipe" })
  const pidFile = path.join(trapped.root, "pipe-holder.pid")
  trapped.options.env.FAKE_PIPE_PID_FILE = pidFile
  const started = Date.now()
  try {
    const trappedRes = await web.createController({ ...trapped.options, openMs: 1200, firstOpenMs: 1200, killGraceMs: 200 }).call("browser_context", { action: "open", browser: "fresh" })
    assert.equal(trappedRes.isError, true)
    assert.ok(Date.now() - started < 6000, `trapped timeout took ${Date.now() - started} ms`)
    assert.match(text(trappedRes), /Details: TRAPPED_PIPE_REASON$/u)
  } finally {
    if (fs.existsSync(pidFile)) {
      try { process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL") } catch {}
    }
  }
})

test("COPY_SOURCE_POLICY carries sanitized role, stage, category and nativeCode diagnostics without leaking paths", async () => {
  const { options, profiles, root } = await setup()
  const edge = path.join(profiles, "edge")
  makeProfile(edge)
  const cookiesPath = path.join(edge, "Profile 1", "Network", "Cookies")
  const controller = web.createController({ ...options, platform: "darwin" })
  try {
    // 1. Non-Windows EBUSY on Cookies at open refuses immediately with sanitized cookie_main / open / filesystem_error / EBUSY.
    const origOpen = fs.openSync
    fs.openSync = (file, ...args) => {
      if (String(file) === cookiesPath) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${cookiesPath}'`), { code: "EBUSY" })
      return origOpen(file, ...args)
    }
    try {
      const refused = await controller.call("browser_context", { action: "open", browser: "mine" })
      assert.equal(refused.isError, true)
      assert.deepEqual(refused.structuredContent, {
        code: "copy_source_policy",
        diagnostic: { role: "cookie_main", stage: "open", category: "filesystem_error", nativeCode: "EBUSY" },
      })
      assert.match(text(refused), /diagnostic cookie_main \/ open \/ filesystem_error \/ EBUSY\./u)
      assert.equal(text(refused).includes(edge), false, "raw profile paths must never leak in diagnostics")
    } finally { fs.openSync = origOpen }

    // 2. Non-standard / missing error codes sanitize to UNKNOWN (and required Cookies.bak gets cookie_companion role).
    const bakPath = path.join(edge, "Profile 1", "Network", "Cookies.bak")
    fs.writeFileSync(bakPath, "bak")
    const origOpen2 = fs.openSync
    fs.openSync = (file, ...args) => {
      if (String(file) === bakPath) throw Object.assign(new Error("weird error"), { code: "bad-code/with/path" })
      return origOpen2(file, ...args)
    }
    try {
      const refused = await controller.call("browser_context", { action: "open", browser: "mine" })
      assert.equal(refused.isError, true)
      assert.deepEqual(refused.structuredContent.diagnostic, {
        role: "cookie_companion", stage: "open", category: "filesystem_error", nativeCode: "UNKNOWN",
      })
    } finally {
      fs.openSync = origOpen2
      fs.rmSync(bakPath, { force: true })
    }

    // 3. A Local State that is not a regular file.
    const localState = path.join(edge, "Local State")
    const cases = [
      ["NOT_REGULAR_FILE", { isSymbolicLink: () => false, isFile: () => false, ino: 1n, dev: 1n, nlink: 1n }],
    ]
    for (const [expectedCode, fakeStat] of cases) {
      const origLstat = fs.lstatSync
      fs.lstatSync = (file, ...args) => String(file) === localState ? fakeStat : origLstat(file, ...args)
      try {
        const refused = await controller.call("browser_context", { action: "open", browser: "mine" })
        assert.equal(refused.isError, true)
        assert.deepEqual(refused.structuredContent.diagnostic, {
          role: "local_state", stage: "lstat", category: "policy_violation", nativeCode: expectedCode,
        })
      } finally { fs.lstatSync = origLstat }
    }

    // 4. Non-symlink non-file essential entry in readdir reports NOT_REGULAR_FILE for cookie_main and network_dir.
    for (const [entryName, expectedRole] of [["Cookies", "cookie_main"], ["Network", "network_dir"]]) {
      const origReaddir = fs.readdirSync
      fs.readdirSync = (dir, opts) => {
        if (String(dir).endsWith("Profile 1") && opts && opts.withFileTypes) {
          return [{ name: entryName, isDirectory: () => false, isFile: () => false, isSymbolicLink: () => false }]
        }
        return origReaddir(dir, opts)
      }
      try {
        const refused = await controller.call("browser_context", { action: "open", browser: "mine" })
        assert.equal(refused.isError, true)
        assert.deepEqual(refused.structuredContent.diagnostic, {
          role: expectedRole, stage: "readdir", category: "policy_violation", nativeCode: "NOT_REGULAR_FILE",
        })
      } finally { fs.readdirSync = origReaddir }
    }

    // 5. Missing error code on non-Error throw sanitizes to UNKNOWN.
    const origOpen3 = fs.openSync
    fs.openSync = (file, ...args) => {
      if (String(file) === localState) throw {}
      return origOpen3(file, ...args)
    }
    try {
      const refused = await controller.call("browser_context", { action: "open", browser: "mine" })
      assert.equal(refused.isError, true)
      assert.deepEqual(refused.structuredContent.diagnostic, {
        role: "local_state", stage: "open", category: "filesystem_error", nativeCode: "UNKNOWN",
      })
    } finally { fs.openSync = origOpen3 }
  } finally { await controller.closeAll() }

  // 6. Direct copyProfile with profile_dir not a directory emits profile_dir / lstat / policy_violation / NOT_DIRECTORY.
  const notDirSource = path.join(root, "not-dir-profile")
  fs.mkdirSync(notDirSource, { recursive: true })
  fs.writeFileSync(path.join(notDirSource, "Local State"), JSON.stringify({ profile: { last_used: "Profile 1" } }))
  fs.writeFileSync(path.join(notDirSource, "Profile 1"), "regular-file")
  assert.throws(
    () => web.copyProfile(notDirSource, path.join(root, "not-dir-dest"), "Microsoft Edge"),
    /COPY_SOURCE_POLICY:.*diagnostic profile_dir \/ lstat \/ policy_violation \/ NOT_DIRECTORY\./u,
  )
})

test("Windows EBUSY on Cookies skips locked cookies with COOKIES_LOCKED, reports headless: true, and routes auth walls to the live browser extension", async () => {
  const { options, profiles, root } = await setup({ platform: "win32" })
  const edge = path.join(profiles, "edge")
  makeProfile(edge)
  // Also place a legacy root Cookies file so we exercise preserving the first locked diagnostic across two cookie groups.
  fs.writeFileSync(path.join(edge, "Profile 1", "Cookies"), "legacy-cookies")
  const networkCookies = path.join(edge, "Profile 1", "Network", "Cookies")
  const rootCookies = path.join(edge, "Profile 1", "Cookies")

  // 1. Both fresh and mine report headless: true, and Windows EBUSY on Cookies opens mine with COOKIES_LOCKED + signIn routing.
  const authNative = fakeDriver()
  authNative.page.url = () => "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"
  const winEnv = { ...options.env, PROGRAMFILES: "C:\\Program Files" }
  const controller = web.createController({ ...options, env: winEnv, platform: "win32", authDriver: authNative.driver })
  try {
    const fresh = json(await controller.call("browser_context", { action: "open", browser: "fresh" }))
    assert.equal(fresh.headless, true)
    await controller.call("browser_context", { action: "close", contextId: fresh.contextId })

    const origOpen = fs.openSync
    fs.openSync = (file, ...args) => {
      if (String(file) === networkCookies || String(file) === rootCookies) {
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" })
      }
      return origOpen(file, ...args)
    }
    let opened
    try {
      opened = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
    } finally { fs.openSync = origOpen }

    assert.equal(opened.headless, true)
    assert.equal(opened.cookiesLocked, true)
    assert.deepEqual(opened.cookieLockDiagnostic, {
      role: "cookie_main", stage: "open", category: "filesystem_error", nativeCode: "EBUSY",
    })
    assert.match(opened.sessionWarning, /^COOKIES_LOCKED:.*cookie_main \/ open \/ filesystem_error \/ EBUSY/u)
    assert.match(opened.sessionWarning, /browser-use on Copilot, Claude in Chrome on Claude Code/u)
    assert.match(opened.sessionWarning, /Reopening mine hits the same lock while that browser is open\./u)
    assert.match(opened.note, /Site cookies stayed in the running browser \(see sessionWarning\)/u)
    assert.doesNotMatch(opened.note, /switch_account/u)

    // Subsequent snapshot on an Entra auth wall carries signIn with reason: "cookies_locked" and headless: true.
    const snap = json(await controller.call("browser_command", { contextId: opened.contextId, args: ["snapshot"] }))
    assert.equal(snap.signIn.state, "needs_live_browser")
    assert.equal(snap.signIn.reason, "cookies_locked")
    assert.equal(snap.signIn.headless, true)
    assert.match(snap.signIn.keepWorking, /browser-use on Copilot, Claude in Chrome on Claude Code/u)

    // 2. Windows EBUSY on Cookies-wal cleans up already-copied main Cookies in dest so no torn DB remains.
    const walSrc = path.join(root, "win-wal-locked")
    makeProfile(walSrc)
    const walFile = path.join(walSrc, "Profile 1", "Network", "Cookies-wal")
    fs.writeFileSync(walFile, "wal-bytes")
    const walDest = path.join(root, "win-wal-locked-dest")
    const origOpen2 = fs.openSync
    fs.openSync = (file, ...args) => {
      if (String(file) === walFile) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" })
      return origOpen2(file, ...args)
    }
    try {
      const copied = web.copyProfile(walSrc, walDest, "Microsoft Edge", { platform: "win32" })
      assert.deepEqual(copied.lockedCookies, { role: "cookie_companion", stage: "open", category: "filesystem_error", nativeCode: "EBUSY" })
      assert.equal(copied.missingCookies, undefined)
      assert.equal(fs.existsSync(path.join(walDest, "Profile 1", "Network", "Cookies")), false, "partial main Cookies is removed when companion is EBUSY")
    } finally { fs.openSync = origOpen2 }

    // 3. Windows still reports EPERM on Cookies as COPY_SOURCE_PERMISSION.
    const origOpen3 = fs.openSync
    fs.openSync = (file, ...args) => {
      if (String(file) === networkCookies) throw Object.assign(new Error("EPERM"), { code: "EPERM" })
      return origOpen3(file, ...args)
    }
    try {
      const perm = await controller.call("browser_context", { action: "open", browser: "mine" })
      assert.equal(perm.isError, true)
      assert.equal(perm.structuredContent.code, "copy_source_permission")
    } finally { fs.openSync = origOpen3 }
  } finally { await controller.closeAll() }
})

test("mine says once that a GitHub sign-out or account switch can sign the person out, while fresh never does (#2730)", async () => {
  const { options, profiles, calls } = await setup()
  makeProfile(path.join(profiles, "edge"))
  const native = fakeDriver()
  native.page.goto = async (url) => {
    native.calls.push(["goto", url])
    native.browserCdp.emit("Fetch.requestPaused", { requestId: url, request: { url } })
    if (native.calls.at(-1)[1] === "Fetch.failRequest") throw new Error("net::ERR_ABORTED")
  }
  const controller = web.createController({ ...options, authDriver: native.driver })
  try {
    const mineOpened = json(await controller.call("browser_context", { action: "open", browser: "mine" }))
    assert.doesNotMatch(mineOpened.note, /switch_account/u)
    assert.match(mineOpened.note, /holds back the first request of each kind and tells you, and from your next action on that kind goes through/u)
    assert.match(mineOpened.note, /browser-use on Copilot, Claude in Chrome on Claude Code/u)
    assert.match(mineOpened.note, /browser: "fresh"/u)

    const switchAccount = () => controller.call("browser_command", {
      contextId: mineOpened.contextId,
      args: ["goto", "https://github.com/switch_account?return_to=SECRET_QUERY"],
    })
    const told = await switchAccount()
    assert.equal(told.isError, true)
    assert.deepEqual(told.structuredContent, { code: "auth_github_session_protected" })
    assert.match(text(told), /^Run that step again only if it was meant to switch accounts: .*Held back: https:\/\/github\.com\/switch_account\./u)
    assert.equal(text(told).includes("SECRET_QUERY"), false)
    assert.equal((await switchAccount()).isError, false)

    // Normal GitHub repository navigation still works cleanly in mine.
    const repoOk = await controller.call("browser_command", {
      contextId: mineOpened.contextId,
      args: ["goto", "https://github.com/ourostack/desk/issues/2730"],
    })
    assert.equal(repoOk.isError, false, text(repoOk))
    
    // browser: "fresh" has a session of its own, so nothing is said about GitHub login, switch_account, logout, or SAML SSO.
    const freshOpened = json(await controller.call("browser_context", { action: "open", browser: "fresh" }))
    for (const url of [
      "https://github.com/login",
      "https://github.com/switch_account",
      "https://github.com/orgs/example/sso",
      "https://github.com/logout",
    ]) {
      const res = await controller.call("browser_command", { contextId: freshOpened.contextId, args: ["goto", url] })
      assert.equal(res.isError, false, `fresh must allow ${url}: ${text(res)}`)
    }
    assert.equal(calls().filter((call) => call.args[1] === "goto").length, 4)
  } finally { await controller.closeAll() }
})
