import { strict as assert } from "node:assert"
import { test } from "node:test"
import { createRequire } from "node:module"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const repoRoot = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))
const require = createRequire(import.meta.url)
const scriptPath = path.join(repoRoot, "scripts", "check-agent-plugins-preview.cjs")
const preview = require(scriptPath)

const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
const MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"

function capture() {
  const sink = { text: "", write: (chunk) => { sink.text += chunk } }
  return sink
}

function withFixtureRepo(fn) {
  const root = mkdtempSync(path.join(tmpdir(), "ap-preview-"))
  const writePlugin = (name, manifest, { skills = true, files = {} } = {}) => {
    const dir = path.join(root, "plugins", name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest))
    if (skills) mkdirSync(path.join(dir, "skills"))
    for (const [file, value] of Object.entries(files)) writeFileSync(path.join(dir, file), JSON.stringify(value))
  }
  try {
    return fn({ root, writePlugin })
  } finally {
    removeTreeSync(root)
  }
}

test("every shipped plugin projects cleanly into an Agent Plugins 1.0.0 manifest", () => {
  for (const name of preview.PLUGINS) {
    const { errors, plugin } = preview.checkPlugin(name, { repoRoot })
    assert.deepEqual(errors, [], `${name} projects cleanly`)
    assert.equal(plugin.$schema, PLUGIN_SCHEMA)
    for (const key of ["agents", "skills", "hooks", "activation", "mcpServers"]) assert.equal(key in plugin, false, `${name}: ${key} lives under extensions`)
  }
  const desk = preview.checkPlugin("desk")
  assert.equal(desk.mcp.$schema, MCP_SCHEMA)
  for (const server of Object.values(desk.mcp.mcpServers)) {
    assert.equal(server.cwd, "./")
    assert.ok(server.args.every((arg) => !arg.includes("COPILOT_PLUGIN_ROOT")) && server.args[0].startsWith("${PLUGIN_ROOT}/"))
  }
  assert.ok(desk.plugin.extensions["com.github.copilot"].agents)
})

test("projectManifest moves host fields under extensions and rewrites MCP servers to portable paths", () => {
  const { plugin, mcp } = preview.projectManifest(
    { $schema: "old", name: "x", version: "1.0.0", skills: "./skills/", mcpServers: "./.mcp.json" },
    {
      local: { type: "stdio", command: "node", args: ["${COPILOT_PLUGIN_ROOT}/a.cjs", 3] },
      commandOnly: { command: "node" },
      remote: { type: "streamable-http", url: "https://example.test/mcp" },
    },
  )
  assert.deepEqual(plugin, { $schema: PLUGIN_SCHEMA, name: "x", version: "1.0.0", extensions: { "com.github.copilot": { skills: "./skills/" } } })
  assert.deepEqual(mcp.mcpServers.local, { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/a.cjs", "3"], cwd: "./" })
  assert.deepEqual(mcp.mcpServers.commandOnly, { command: "node", cwd: "./" })
  assert.deepEqual(mcp.mcpServers.remote, { type: "streamable-http", url: "https://example.test/mcp" })

  const portableOnly = preview.projectManifest({ name: "x" }, null)
  assert.deepEqual(portableOnly, { plugin: { $schema: PLUGIN_SCHEMA, name: "x" }, mcp: null })
})

test("validatePluginJson accepts the 1.0.0 shape and names each violation", () => {
  const good = { $schema: PLUGIN_SCHEMA, name: "desk", version: "1.0.0", author: { name: "x" }, keywords: ["a"], extensions: { "com.github.copilot": {} } }
  assert.deepEqual(preview.validatePluginJson(good), [])
  assert.deepEqual(preview.validatePluginJson([]), ["plugin.json must be an object"])
  assert.deepEqual(preview.validatePluginJson(null), ["plugin.json must be an object"])
  for (const [bad, pattern] of [
    [{ ...good, $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json" }, /\$schema must be/u],
    [{ ...good, skills: "./skills/" }, /unexpected top-level key "skills"/u],
    [{ ...good, name: "Desk" }, /name must be/u],
    [{ ...good, name: "a--b" }, /name must be/u],
    [{ ...good, name: "" }, /name must be/u],
    [{ ...good, name: 7 }, /name must be/u],
    [{ ...good, name: "x".repeat(65) }, /name must be/u],
    [{ ...good, version: 1 }, /version must be a string/u],
    [{ ...good, author: "x" }, /author must be an object/u],
    [{ ...good, author: { name: "x", nick: "y" } }, /author\.nick is not allowed/u],
    [{ ...good, author: { email: 5 } }, /author\.email must be a string/u],
    [{ ...good, keywords: [1] }, /keywords/u],
    [{ ...good, keywords: "a" }, /keywords/u],
    [{ ...good, extensions: [] }, /extensions must be an object/u],
    [{ ...good, extensions: { copilot: {} } }, /reverse-domain namespace/u],
    [{ ...good, extensions: { "com.github.copilot": "no" } }, /extensions\["com.github.copilot"\]/u],
    [{ name: "desk" }, /\$schema must be/u],
  ]) {
    assert.match(preview.validatePluginJson(bad).join("\n"), pattern)
  }
})

test("validateMcpJson checks the file and each server against its transport", () => {
  const mcpGood = {
    $schema: MCP_SCHEMA,
    mcpServers: {
      a: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/x.cjs"], env: { A: "1" }, cwd: "./" },
      b: { type: "stdio", command: "node", cwd: "${PLUGIN_DATA}" },
      c: { type: "sse", url: "https://example.test/sse", headers: { A: "1" } },
      d: { type: "streamable-http", url: "https://example.test/mcp" },
    },
  }
  assert.deepEqual(preview.validateMcpJson(mcpGood), [])
  assert.deepEqual(preview.validateMcpJson("x"), ["mcp.json must be an object"])
  for (const [server, pattern] of [
    ["x", /mcpServers\.a must be an object/u],
    [{ command: "node" }, /type must be/u],
    [{ type: "stdio", command: "node", cwd: "mcp" }, /cwd must start with/u],
    [{ type: "stdio", command: "node", cwd: 1 }, /cwd must start with/u],
    [{ type: "stdio", command: "node", args: ["${COPILOT_PLUGIN_ROOT}/x"] }, /COPILOT_PLUGIN_ROOT/u],
    [{ type: "stdio", command: "node", args: "x" }, /args must be an array of strings/u],
    [{ type: "stdio", command: "node", args: [1] }, /args must be an array of strings/u],
    [{ type: "stdio", command: "node", env: { PLUGIN_ROOT: "x" } }, /must not set PLUGIN_ROOT/u],
    [{ type: "stdio", command: "node", env: { PLUGIN_DATA: "x" } }, /must not set PLUGIN_DATA/u],
    [{ type: "stdio", command: "node", env: { A: 1 } }, /env\.A must be a string/u],
    [{ type: "stdio", command: "node", env: [] }, /env must be an object/u],
    [{ type: "stdio", command: "" }, /command must be/u],
    [{ type: "stdio" }, /command must be/u],
    [{ type: "stdio", command: "node", url: "x" }, /unexpected key "url"/u],
    [{ type: "streamable-http" }, /url must be/u],
    [{ type: "sse", url: "" }, /url must be/u],
    [{ type: "sse", url: "u", headers: { A: 1 } }, /headers must be an object of strings/u],
    [{ type: "sse", url: "u", headers: "x" }, /headers must be an object of strings/u],
  ]) {
    assert.match(preview.validateMcpJson({ ...mcpGood, mcpServers: { a: server } }).join("\n"), pattern)
  }
  assert.match(preview.validateMcpJson({ ...mcpGood, extra: 1 }).join("\n"), /unexpected top-level key "extra"/u)
  assert.match(preview.validateMcpJson({ mcpServers: {} }).join("\n"), /\$schema must be/u)
  assert.match(preview.validateMcpJson({ $schema: MCP_SCHEMA, mcpServers: [] }).join("\n"), /mcpServers must be an object/u)
})

test("checkPlugin reads MCP servers from a file, inline or not at all, and requires skills/", () => {
  withFixtureRepo(({ root, writePlugin }) => {
    writePlugin("from-file", { name: "from-file", mcpServers: "./servers.json" }, {
      files: { "servers.json": { mcpServers: { a: { type: "stdio", command: "node", args: ["${COPILOT_PLUGIN_ROOT}/x"] } } } },
    })
    writePlugin("inline", { name: "inline", mcpServers: { a: { type: "sse", url: "https://example.test" } } })
    writePlugin("none", { name: "none", mcpServers: 5 }, { skills: false })

    const fromFile = preview.checkPlugin("from-file", { repoRoot: root })
    assert.deepEqual(fromFile.errors, [])
    assert.deepEqual(fromFile.mcp.mcpServers.a.args, ["${PLUGIN_ROOT}/x"])
    const inline = preview.checkPlugin("inline", { repoRoot: root })
    assert.deepEqual(inline.errors, [])
    assert.equal(inline.mcp.mcpServers.a.url, "https://example.test")
    const none = preview.checkPlugin("none", { repoRoot: root })
    assert.equal(none.mcp, null)
    assert.deepEqual(none.errors, ["none: skills/ directory is missing"])
  })
})

test("run reports each plugin and fails when any projection is invalid", () => {
  withFixtureRepo(({ root, writePlugin }) => {
    writePlugin("good", { name: "good", version: "1.0.0" })
    writePlugin("bad", { name: "Bad", agents: "./agents/", mcpServers: { a: { type: "stdio", command: "node" } } })
    const stdout = capture()
    const stderr = capture()
    assert.equal(preview.run({ repoRoot: root, plugins: ["good"], stdout, stderr }), 0)
    assert.equal(stdout.text, "good: ok (Agent Plugins 1.0.0 preview; 0 MCP servers; 0 host fields under extensions)\n")
    assert.equal(stderr.text, "")
    assert.equal(preview.run({ repoRoot: root, plugins: ["good", "bad"], stdout, stderr }), 1)
    assert.match(stdout.text, /bad: FAILED \(Agent Plugins 1\.0\.0 preview; 1 MCP servers; 1 host fields under extensions\)/u)
    assert.match(stderr.text, /^bad: plugin\.json: name must be/mu)
  })
})

test("the CLI checks the checked-in plugins and exits 0", () => {
  const result = spawnSync(process.execPath, [scriptPath], { cwd: repoRoot, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  for (const name of preview.PLUGINS) assert.match(result.stdout, new RegExp(`^${name}: ok `, "mu"))
})

test("checkPortableArtifacts verifies Desk's com.github.copilot portable manifests and rejects drift or extensions/", () => {
  assert.deepEqual(preview.checkPortableArtifacts("desk"), [])
  assert.deepEqual(preview.checkPortableArtifacts("crew", { repoRoot }), [])

  withFixtureRepo(({ root, writePlugin }) => {
    writePlugin("desk", { name: "desk", version: "1.0.0", mcpServers: "./.mcp.copilot.json" }, {
      files: { ".mcp.copilot.json": { mcpServers: { desk: { type: "stdio", command: "node", args: ["${COPILOT_PLUGIN_ROOT}/mcp/bootstrap.cjs"] } } } },
    })
    assert.match(preview.checkPortableArtifacts("desk", { repoRoot: root }).join("\n"), /vendor directory is missing/u)

    const vendorDir = path.join(root, "plugins", "desk", "com.github.copilot")
    mkdirSync(vendorDir, { recursive: true })
    assert.match(preview.checkPortableArtifacts("desk", { repoRoot: root }).join("\n"), /plugin\.portable\.json is missing[\s\S]*mcp\.portable\.json is missing/u)

    writeFileSync(path.join(vendorDir, "plugin.portable.json"), JSON.stringify({
      $schema: PLUGIN_SCHEMA,
      name: "desk",
      version: "0.0.1",
      extensions: { "com.github.copilot": { hooks: "./hooks/missing.json", note: "not-a-path" } },
    }))
    writeFileSync(path.join(vendorDir, "mcp.portable.json"), JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/wrong/mcp.schema.json",
      mcpServers: { desk: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/mcp/other.cjs"], cwd: "./" } },
    }))
    mkdirSync(path.join(vendorDir, "extensions"))
    const errors = preview.checkPortableArtifacts("desk", { repoRoot: root }).join("\n")
    assert.match(errors, /extensions\/ must not exist/u)
    assert.match(errors, /"version" drifted/u)
    assert.match(errors, /target "\.\/hooks\/missing\.json" does not exist/u)
    assert.match(errors, /\$schema must be/u)
    assert.match(errors, /mcp\.portable\.json drifted/u)

    // Plugin without MCP and with an invalid portable plugin missing extensions["com.github.copilot"].
    writePlugin("plain", { name: "plain", version: "1.0.0" })
    const plainVendor = path.join(root, "plugins", "plain", "com.github.copilot")
    mkdirSync(plainVendor, { recursive: true })
    writeFileSync(path.join(plainVendor, "plugin.portable.json"), JSON.stringify({ name: "plain", version: "1.0.0" }))
    const plainErrors = preview.checkPortableArtifacts("plain", { repoRoot: root }).join("\n")
    assert.match(plainErrors, /\$schema must be/u)
    assert.match(plainErrors, /must declare extensions\["com\.github\.copilot"\]/u)
  })
})
