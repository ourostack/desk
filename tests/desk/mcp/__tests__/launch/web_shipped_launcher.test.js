// Desk's own launch forms must pass the authenticated-output runtime check, so `browser_context open browser=mine` is not refused before the
// driver loads (#1390): the Claude Code / Codex and Copilot launches of Desk, and the desk-web launcher that servers from before #4460 still run with.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn } from "node:child_process"
import fs from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { OLD_WEB_LAUNCHER } from "./_old_web_launcher.js"

const require = createRequire(import.meta.url)
const repoRoot = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))
const pluginRoot = path.join(repoRoot, "plugins", "desk")
const web = require(path.join(pluginRoot, "mcp", "web.cjs"))
const shipped = JSON.parse(fs.readFileSync(path.join(pluginRoot, ".mcp.claude-codex.json"), "utf8")).mcpServers.desk
const old = ["-e", OLD_WEB_LAUNCHER]

const STUB_DRIVER = `
const fs = require("fs"), path = require("path")
exports.chromium = { launchPersistentContext() {
  fs.writeFileSync(path.join(__dirname, "reached"), "1")
  throw new Error("synthetic stub driver stops here")
} }
`

// Starts the shipped launch command with synthetic state, home and driver, sends one browser_context open, and returns its text.
// With `twice`, the same call is sent again once the first is answered.
async function openMine(launch, { twice = false } = {}) {
  const root = await mkTempRoot("desk-web-launcher-")
  const home = path.join(root, "home")
  const state = path.join(root, "state")
  const driverDir = path.join(state, `playwright-core-${web.PLAYWRIGHT_VERSION}`, "node_modules", "playwright-core")
  fs.mkdirSync(path.join(driverDir, "lib", "tools", "cli-client"), { recursive: true })
  fs.writeFileSync(path.join(driverDir, "lib", "tools", "cli-client", "cli.js"), "")
  fs.writeFileSync(path.join(driverDir, "package.json"), JSON.stringify({ name: "playwright-core", version: web.PLAYWRIGHT_VERSION, main: "index.js" }))
  fs.writeFileSync(path.join(driverDir, "index.js"), STUB_DRIVER)
  const profile = path.join(home, "Library", "Application Support", "Microsoft Edge")
  fs.mkdirSync(path.join(home, "Library", "Keychains"), { recursive: true })
  fs.mkdirSync(path.join(profile, "Default", "Network"), { recursive: true })
  fs.writeFileSync(path.join(profile, "Local State"), JSON.stringify({ profile: { last_used: "Default" } }))
  fs.writeFileSync(path.join(profile, "Default", "Network", "Cookies"), "synthetic")
  const exe = path.join(home, "Applications", "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge")
  fs.mkdirSync(path.dirname(exe), { recursive: true })
  fs.writeFileSync(exe, "")

  const env = { ...process.env, HOME: home, USERPROFILE: home, DESK_BROWSER_STATE_DIR: state, DESK_PLUGIN_ROOT: pluginRoot, DESK_WEB_IDLE_MS: "0" }
  for (const key of ["NODE_OPTIONS", "DEBUG", "DEBUG_FILE", "PWDEBUG"]) delete env[key]
  const child = spawn(process.execPath, launch, { cwd: pluginRoot, env, stdio: ["pipe", "pipe", "pipe"] })
  try {
    const answer = (id) => new Promise((resolve, reject) => {
      let out = ""
      const timer = setTimeout(() => reject(new Error("no reply from desk-web")), 30000)
      child.stdout.on("data", (chunk) => {
        out += chunk
        for (const line of out.split("\n")) {
          let message
          try { message = JSON.parse(line) } catch { continue }
          if (message.id === id) { clearTimeout(timer); resolve(message) }
        }
      })
      child.on("error", reject)
    })
    const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } })
    send({ method: "notifications/initialized" })
    const open = async (id) => {
      const reply = answer(id)
      send({ id, method: "tools/call", params: { name: "browser_context", arguments: { action: "open", browser: "mine" } } })
      return { text: JSON.stringify((await reply).result), reached: fs.existsSync(path.join(driverDir, "reached")) }
    }
    const first = await open(2)
    return twice ? { text: first.text, reachedFirst: first.reached, reached: (await open(3)).reached } : first
  } finally {
    child.kill()
  }
}

test("the shipped Claude/Codex and Copilot launches and the old desk-web launcher open mine past the runtime check", { skip: process.platform !== "darwin" }, async () => {
  assert.equal(shipped.command, "node")
  assert.equal(shipped.args[0], "-e")
  for (const launch of [shipped.args, [path.join(pluginRoot, "mcp", "bootstrap.cjs")], old]) {
    const { text, reached } = await openMine(launch)
    assert.doesNotMatch(text, /running with/u)
    assert.equal(reached, true, text)
  }
})

test("an inline script other than the old launcher, --require and an extra flag are named once, and the same call again opens mine", { skip: process.platform !== "darwin" }, async () => {
  const body = OLD_WEB_LAUNCHER.replace("var fs=require('fs')", "var x=1;var fs=require('fs')")
  assert.notEqual(body, OLD_WEB_LAUNCHER)
  const preload = path.join(await mkTempRoot("desk-web-preload-"), "preload.cjs")
  fs.writeFileSync(preload, "")
  for (const [launch, flags] of [
    [["-e", body], "-e"],
    [["--require", preload, ...old], "--require, -e"],
    [["--no-warnings", ...old], "--no-warnings, -e"],
  ]) {
    const { text, reachedFirst, reached } = await openMine(launch, { twice: true })
    assert.ok(text.includes(`running with ${flags}, which can write`), text)
    assert.equal(reachedFirst, false)
    assert.equal(reached, true)
  }
})
