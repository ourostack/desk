// Desk's cross-platform MCP bootstrap (mcp/bootstrap.cjs).
//
// The bootstrap is what both host MCP configs run with whatever `node` the host has. It must parse and run on very old Node, find the best installed Node (preferring one whose ABI has a Desk runtime pack), run index.js in that Node, and, when no compatible Node exists, serve the MCP handshake itself with degraded:node_missing and an install command for this machine.
//
// In-process tests load the bootstrap with `require` and inject the platform, environment, probe, spawn and streams, so every branch (including the Windows layouts) is measured on any host. Spawned tests run it under real Node releases with a temporary HOME. Tests named "native:" also run in the Windows CI job.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { removeTree } from "../_remove_tree.js"
import { createRequire } from "node:module"
import * as path from "node:path"
import { PassThrough } from "node:stream"
import { pathToFileURL } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import {
  bootstrapPath,
  indexPath,
  installedNodesByMajor,
  isolatedEnv,
  makeIsolatedHome,
  mcpRoot,
  runHandshake,
  toolPayload,
} from "./_mcp_handshake.js"

const require = createRequire(import.meta.url)
const bootstrap = require(bootstrapPath)
const { TOOL_NAMES } = await import(pathToFileURL(path.join(mcpRoot, "src", "tool-names.js")).href)
// What a host sees: the server's own tools, then the browser tools the bootstrap puts beside them.
const SERVED_NAMES = [...TOOL_NAMES, ...require(path.join(mcpRoot, "web.cjs")).BROWSER_TOOL_NAMES]
const packageJson = JSON.parse(readFileSync(path.join(mcpRoot, "package.json"), "utf8"))
const nodes = installedNodesByMajor()
// The target is 3 s, and every spawned handshake records its measured time in the test output against it. The assertion allows more where the machine is not ours to control: a fresh Windows CI runner (15 s, half the hosts' 30 s MCP startup timeout) and shared POSIX CI runners (10 s), where a loaded runner has pushed a sub-second handshake past 3 s.
const HANDSHAKE_TARGET_MS = 3000
const HANDSHAKE_BUDGET_MS = process.platform === "win32" ? 15000 : process.env.CI ? 10000 : HANDSHAKE_TARGET_MS

function recordHandshake(t, result, label) {
  t.diagnostic(`${label}: handshake in ${result.handshakeMs} ms (target ${HANDSHAKE_TARGET_MS} ms, asserted budget ${HANDSHAKE_BUDGET_MS} ms)`)
}

// Windows can keep a just-exited child's files busy for a moment (EBUSY): remove a spawned test's fixture with the shared retrying removal.
function removeFixture(t, root) {
  t.after(() => removeTree(root))
}

// ---- fixtures ----

// These tests hand the bootstrap's macOS and Linux branch (platform "darwin" or "linux") a temporary desk under C:\\...: that branch splits PATH on ":" and so cuts a drive letter in two, and it looks for sh-script nodes that Windows cannot run. Windows never takes that branch; its own layouts are covered by "Windows discovery covers ..." and the "native:" tests.
const posixBranchOnly = process.platform === "win32" ? "the macOS and Linux discovery branch splits PATH on ':', which cuts a Windows drive letter; Windows takes its own branch, covered by the Windows discovery test" : false

const fixtureProbes = new Map()

/** A fake `node` (a POSIX sh script, whatever its name) that answers the bootstrap's probe and, when run, prints its label and arguments. */
function fakeNode(file, version, abi, { label = file, broken = false, exitCode = 0 } = {}) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, [
    "#!/bin/sh",
    `if [ "$1" = "-e" ]; then ${broken ? "exit 1" : `printf 'v${version} ${abi}'; exit 0`}; fi`,
    `printf 'ran %s' ${JSON.stringify(label)}`,
    `for arg in "$@"; do printf ' [%s]' "$arg"; done`,
    "printf '\\n'",
    `exit ${exitCode}`,
    "",
  ].join("\n"))
  chmodSync(file, 0o755)
  fixtureProbes.set(realpathSync(file), broken || !/^\d+\.\d+\.\d+$/u.test(version) || !/^\d+$/u.test(abi) ? null : { version, abi })
  return file
}

function probeFixtureNode(file, env, timeoutMs) {
  if (process.platform !== "win32") return bootstrap.probeNode(file, env, timeoutMs)
  try {
    return fixtureProbes.get(realpathSync(file)) ?? null
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

// Selection tests check which Node is chosen, not how fast a probe runs, so their probes are not raced against the real clock. A freshly written fake node usually answers in milliseconds, but on a loaded machine one has taken more than the whole 3 s probe budget. The budget itself is tested with a controlled clock.
const FAKE_PROBE_TIMEOUT_MS = 30000

/** Options for a fixture machine. POSIX probes execute the shell fixture; Windows uses its declared metadata because it cannot execute a shebang file. A separate native test probes the real Node on every host. */
function machine(root, overrides = {}) {
  const env = overrides.env ?? { PATH: "" }
  return {
    env,
    platform: "darwin",
    arch: "arm64",
    homeDir: path.join(root, "home"),
    mcpRoot,
    current: { path: path.join(root, "current", "node"), version: "v16.20.2", abi: "93" },
    systemPrefix: path.join(root, "sysroot"),
    now: () => 0,
    probe: (file) => probeFixtureNode(file, env, FAKE_PROBE_TIMEOUT_MS),
    ...overrides,
  }
}

test("native: the running Node answers the production version and ABI probe", () => {
  assert.deepEqual(bootstrap.probeNode(process.execPath, process.env, FAKE_PROBE_TIMEOUT_MS), {
    version: process.versions.node,
    abi: process.versions.modules,
  })
})

function collect(output) {
  const chunks = []
  output.on("data", (chunk) => chunks.push(chunk))
  return () => Buffer.concat(chunks).toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

function copyIdleProxy(mcp) {
  mkdirSync(path.join(mcp, "src", "runtime"), { recursive: true })
  for (const file of ["idle-proxy.cjs", "call-outcomes.cjs", "src/runtime/late-answer.cjs"]) copyFileSync(path.join(mcpRoot, file), path.join(mcp, file))
}

// ---- it must run on very old Node ----

test("the bootstrap, its idle proxy and its browser front use only syntax and built-ins that Node 8 has", () => {
  for (const [file, builtins] of [[bootstrapPath, ["./browser-front.cjs", "./idle-proxy.cjs", "child_process", "fs", "os", "path", "url"]], [path.join(path.dirname(bootstrapPath), "idle-proxy.cjs"), ["./call-outcomes.cjs", "./src/runtime/late-answer.cjs", "child_process", "crypto", "path", "v8", "vm"]], [path.join(path.dirname(bootstrapPath), "src", "runtime", "late-answer.cjs"), ["crypto", "fs", "path"]], [path.join(path.dirname(bootstrapPath), "call-outcomes.cjs"), ["child_process", "crypto", "fs", "os", "path"]], [path.join(path.dirname(bootstrapPath), "browser-front.cjs"), ["fs", "inspector", "path", "stream"]]]) {
    const source = readFileSync(file, "utf8")
    // Strings first (one holds a URL), then comments.
    const code = source.replace(/"(?:[^"\\]|\\.)*"/gu, "\"\"").replace(/\/\/.*$/gmu, "").replace(/\/\*[\s\S]*?\*\//gu, "")
    for (const [name, pattern] of [
      ["arrow functions", /=>/u],
      ["template literals", /`/u],
      ["const or let", /\b(?:const|let)\s/u],
      ["optional chaining or nullish coalescing", /\?\.|\?\?/u],
      ["spread or rest", /\.\.\./u],
      ["classes", /\bclass\s/u],
      ["async functions", /\basync\s|\bawait\s/u],
      ["structuredClone", /structuredClone/u],
      ["destructuring", /\b(?:var)\s*[{[]/u],
    ]) {
      assert.doesNotMatch(code, pattern, `${path.basename(file)} must not use ${name}`)
    }
    const modules = [...source.matchAll(/require\("([^"]+)"\)/gu)].map((match) => match[1]).sort()
    assert.deepEqual([...new Set(modules)], builtins)
  }
  assert.match(readFileSync(bootstrapPath, "utf8"), /Known limit: .*no `node` executable at all/u)
})

for (const major of [16, 20, 22, 24]) {
  test(`the bootstrap loads and exports its API on Node ${major}`, {
    skip: nodes.has(major) ? false : `no Node ${major} is installed here`,
  }, () => {
    const result = spawnSync(nodes.get(major).executable, ["-e", `var b = require(${JSON.stringify(bootstrapPath)}); process.stdout.write(typeof b.run + " " + b.satisfies("22.1.0", ">=20"))`], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", NODE_OPTIONS: "" },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, "function true")
  })
}

// ---- engines range and package metadata ----

const rangeCases = [
  [">=20.0.0", "16.20.2", false], [">=20.0.0", "20.0.0", true], [">= 20", "20.1.0", true], [">= 20", "19.9.9", false],
  ["^20 || ^22", "22.1.0", true], ["^20 || ^22", "21.9.0", false], ["^20 || ^22", "23.0.0", false],
  ["~20.1", "20.1.9", true], ["~20.1", "20.2.0", false], ["~20.1.3", "20.1.4", true], ["~20.1.3", "20.1.2", false],
  [">=20 <23", "22.9.9", true], [">=20 <23", "23.0.0", false], [">20", "20.9.0", false], [">20", "21.0.0", true],
  [">20.1.0", "20.1.1", true], [">20.1.0", "20.1.0", false], ["<=22", "22.9.0", true], ["<=22", "23.0.0", false],
  ["<=22.1.0", "22.1.0", true], ["<=22.1.0", "22.1.1", false], ["<22", "21.9.9", true], ["<22", "22.0.0", false],
  ["22.3.1", "22.3.1", true], ["22.3.1", "22.3.0", false], ["=22", "22.8.0", true], ["=22", "23.0.0", false],
  ["22.x", "22.8.0", true], ["22.x", "23.0.0", false], ["v22.3", "22.3.5", true], ["v22.3", "22.4.0", false],
  ["^0.2.3", "0.2.9", true], ["^0.2.3", "0.3.0", false], ["^0.0.3", "0.0.3", true], ["^0.0.3", "0.0.4", false],
  ["^0.2", "0.2.9", true], ["^0.2", "0.3.0", false], ["*", "16.0.0", true], ["", "16.0.0", true], ["x", "1.0.0", true],
  [">=20.0.0", "20.10.0", true], [">=20.9.0", "20.10.0", true], ["latest", "22.0.0", false], [">=26", "25.9.9", false],
  [">*", "22.0.0", false], [">=20.0.0", "not-a-version", false], ["~20", "20.9.0", true], ["~20", "21.0.0", false],
  ["^0", "0.9.0", true], ["^0", "1.0.0", false], ["^0.0", "0.0.5", true], ["^0.0", "0.1.0", false],
  ["=*", "1.0.0", true], [">=*", "1.0.0", true], ["<=*", "1.0.0", true], ["<*", "1.0.0", false],
]

test("engines ranges follow npm semver for plain majors, minors and patches", () => {
  for (const [range, version, expected] of rangeCases) {
    assert.equal(bootstrap.satisfies(version, range), expected, `${JSON.stringify(range)} vs ${version}`)
  }
  assert.equal(bootstrap.satisfies("v22.1.0", ">=20"), true)
})

test("the bootstrap reads engines.node and the runtime pack ABIs from the same files index.js uses", async () => {
  assert.deepEqual(bootstrap.readPackage(mcpRoot), { range: packageJson.engines.node, version: packageJson.version })
  const root = await mkTempRoot("desk-bootstrap-package-")
  assert.deepEqual(bootstrap.readPackage(root), { range: ">=22.18.0", version: null })
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "9.9.9", engines: {} }))
  assert.deepEqual(bootstrap.readPackage(root), { range: ">=22.18.0", version: "9.9.9" })

  for (const [platform, arch] of [
    ["darwin", "arm64"],
    ["darwin", "x64"],
    ["linux", "x64"],
    ["linux", "arm64"],
    ["win32", "x64"],
    ["win32", "arm64"],
  ]) {
    assert.deepEqual(bootstrap.packAbis(mcpRoot, packageJson.version, platform, arch), ["any"])
  }
  assert.deepEqual(bootstrap.packAbis(mcpRoot, null, "darwin", "arm64"), [])
  assert.deepEqual(bootstrap.packAbis(root, "9.9.9", "darwin", "arm64"), [])
  mkdirSync(path.join(root, "artifacts", "runtime-deps", "9.9.9"), { recursive: true })
  writeFileSync(path.join(root, "artifacts", "runtime-deps", "9.9.9", "support-matrix.json"), JSON.stringify({ targets: "none" }))
  assert.deepEqual(bootstrap.packAbis(root, "9.9.9", "darwin", "arm64"), [])
  // A corrupt matrix with null or foreign entries still yields the good ones.
  writeFileSync(path.join(root, "artifacts", "runtime-deps", "9.9.9", "support-matrix.json"), JSON.stringify({ targets: [null, 7, { platform: "darwin", arch: "arm64", node_abi: 127 }, { platform: "darwin", arch: "arm64", node_abi: "127" }] }))
  assert.deepEqual(bootstrap.packAbis(root, "9.9.9", "darwin", "arm64"), ["127"])
  assert.deepEqual(bootstrap.packAbis(root, "9.9.9", "sunos", "sparc"), [])
  // Duplicate universal targets collapse to a single "any".
  writeFileSync(path.join(root, "artifacts", "runtime-deps", "9.9.9", "support-matrix.json"), JSON.stringify({ targets: [{ platform: "any", arch: "any", node_abi: "any" }, { platform: "any", arch: "any", node_abi: "any" }] }))
  assert.deepEqual(bootstrap.packAbis(root, "9.9.9", "darwin", "x64"), ["any"])
})

// ---- discovery ----

test("POSIX discovery covers PATH, nvm, fnm, Volta, asdf, mise, Homebrew and the system", {
  skip: process.platform === "win32" ? "POSIX PATH and execute-bit fixture; Windows discovery has its own test" : false,
}, async () => {
  const root = await mkTempRoot("desk-bootstrap-posix-")
  const home = path.join(root, "home")
  const prefix = path.join(root, "sysroot")
  const expected = [
    fakeNode(path.join(root, "path-bin", "node"), "16.20.2", "93"),
    fakeNode(path.join(home, ".nvm", "versions", "node", "v22.9.0", "bin", "node"), "22.9.0", "127"),
    fakeNode(path.join(root, "custom-fnm", "node-versions", "v22.9.1", "installation", "bin", "node"), "22.9.1", "127"),
    fakeNode(path.join(home, ".local", "share", "fnm", "node-versions", "v22.9.2", "installation", "bin", "node"), "22.9.2", "127"),
    fakeNode(path.join(home, "Library", "Application Support", "fnm", "node-versions", "v22.9.3", "installation", "bin", "node"), "22.9.3", "127"),
    fakeNode(path.join(home, ".fnm", "node-versions", "v22.9.4", "installation", "bin", "node"), "22.9.4", "127"),
    fakeNode(path.join(home, ".volta", "tools", "image", "node", "22.9.5", "bin", "node"), "22.9.5", "127"),
    fakeNode(path.join(home, ".asdf", "installs", "nodejs", "22.9.6", "bin", "node"), "22.9.6", "127"),
    fakeNode(path.join(home, ".local", "share", "mise", "installs", "node", "22.9.7", "bin", "node"), "22.9.7", "127"),
    fakeNode(path.join(prefix, "opt", "homebrew", "bin", "node"), "22.9.8", "127"),
    fakeNode(path.join(prefix, "usr", "local", "bin", "node"), "22.9.9", "127"),
    fakeNode(path.join(prefix, "opt", "homebrew", "opt", "node@22", "bin", "node"), "22.10.0", "127"),
    fakeNode(path.join(prefix, "usr", "local", "opt", "node@20", "bin", "node"), "20.10.0", "115"),
    fakeNode(path.join(prefix, "usr", "bin", "node"), "20.11.0", "115"),
  ]
  // Another Homebrew formula is not Node.
  fakeNode(path.join(prefix, "opt", "homebrew", "opt", "openssl@3", "bin", "node"), "22.0.0", "127")
  // Not executable, and a directory named node: both ignored.
  writeFileSync(path.join(home, ".nvm", "versions", "node", "v22.9.0", "bin", "npm"), "")
  mkdirSync(path.join(home, ".nvm", "versions", "node", "v99.0.0", "bin", "node"), { recursive: true })
  const plain = path.join(home, ".volta", "tools", "image", "node", "25.0.0", "bin", "node")
  mkdirSync(path.dirname(plain), { recursive: true })
  writeFileSync(plain, "")
  const found = bootstrap.candidatePaths({
    env: { PATH: [path.join(root, "path-bin"), "", path.join(root, "missing")].join(":"), FNM_DIR: path.join(root, "custom-fnm") },
    platform: "darwin",
    homeDir: home,
    systemPrefix: prefix,
  })
  assert.deepEqual(found, expected)

  // Each manager's own override variable wins over its default folder.
  const custom = {
    NVM_DIR: path.join(root, "o-nvm"),
    VOLTA_HOME: path.join(root, "o-volta"),
    ASDF_DATA_DIR: path.join(root, "o-asdf"),
    MISE_DATA_DIR: path.join(root, "o-mise"),
    XDG_DATA_HOME: path.join(root, "o-xdg"),
  }
  const overridden = [
    fakeNode(path.join(custom.NVM_DIR, "versions", "node", "v22.1.0", "bin", "node"), "22.1.0", "127"),
    fakeNode(path.join(custom.XDG_DATA_HOME, "fnm", "node-versions", "v22.1.1", "installation", "bin", "node"), "22.1.1", "127"),
    fakeNode(path.join(custom.VOLTA_HOME, "tools", "image", "node", "22.1.2", "bin", "node"), "22.1.2", "127"),
    fakeNode(path.join(custom.ASDF_DATA_DIR, "installs", "nodejs", "22.1.3", "bin", "node"), "22.1.3", "127"),
    fakeNode(path.join(custom.MISE_DATA_DIR, "installs", "node", "22.1.4", "bin", "node"), "22.1.4", "127"),
  ]
  const foundCustom = bootstrap.candidatePaths({ env: custom, platform: "linux", homeDir: path.join(root, "nobody"), systemPrefix: path.join(root, "none") })
  assert.deepEqual(foundCustom, overridden)
  assert.deepEqual(bootstrap.candidatePaths({ env: {}, platform: "linux", homeDir: "", systemPrefix: path.join(root, "none") }), [])
})

test("Windows discovery covers PATH, nvm-windows, fnm, Volta, mise and Program Files", async () => {
  const root = await mkTempRoot("desk-bootstrap-windows-")
  const appData = path.join(root, "AppData", "Roaming")
  const localAppData = path.join(root, "AppData", "Local")
  const programFiles = path.join(root, "Program Files")
  const programFilesX86 = path.join(root, "Program Files (x86)")
  const installed = path.join(appData, "fnm", "node-versions", "v24.2.0", "installation", "node.exe")
  const expected = [
    fakeNode(path.join(root, "bin one", "node.exe"), "16.20.2", "93"),
    fakeNode(path.join(root, "nvm-home", "v22.9.0", "node.exe"), "22.9.0", "127"),
    fakeNode(path.join(appData, "nvm", "v22.9.1", "node.exe"), "22.9.1", "127"),
    fakeNode(path.join(root, "nvm-symlink", "node.exe"), "24.1.0", "137"),
    fakeNode(path.join(root, "fnm-dir", "node-versions", "v24.1.1", "installation", "node.exe"), "24.1.1", "137"),
    fakeNode(installed, "24.2.0", "137"),
    fakeNode(path.join(localAppData, "fnm", "node-versions", "v24.2.1", "installation", "node.exe"), "24.2.1", "137"),
  ]
  // fnm's per-shell folders are links into node-versions; they are listed too, and deduplicated by real path later.
  mkdirSync(path.join(localAppData, "fnm_multishells"), { recursive: true })
  symlinkSync(path.dirname(installed), path.join(localAppData, "fnm_multishells", "123_456"))
  expected.push(path.join(localAppData, "fnm_multishells", "123_456", "node.exe"))
  expected.push(
    fakeNode(path.join(localAppData, "Volta", "tools", "image", "node", "24.3.0", "node.exe"), "24.3.0", "137"),
    fakeNode(path.join(localAppData, "mise", "installs", "node", "24.3.1", "node.exe"), "24.3.1", "137"),
    fakeNode(path.join(programFiles, "nodejs", "node.exe"), "24.4.0", "137"),
    fakeNode(path.join(programFilesX86, "nodejs", "node.exe"), "22.4.0", "127"),
  )
  const env = {
    PATH: [path.join(root, "bin one"), path.join(root, "missing")].join(";"),
    NVM_HOME: path.join(root, "nvm-home"),
    NVM_SYMLINK: path.join(root, "nvm-symlink"),
    FNM_DIR: path.join(root, "fnm-dir"),
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    ProgramFiles: programFiles,
    "ProgramFiles(x86)": programFilesX86,
  }
  const found = bootstrap.candidatePaths({ env, platform: "win32", homeDir: path.join(root, "profile") })
  assert.deepEqual(found, expected)

  // A Windows machine with none of those variables set still looks in the default Program Files.
  assert.deepEqual(bootstrap.candidatePaths({ env: {}, platform: "win32", homeDir: "" }).filter((file) => !file.startsWith("C:")), [])
})

function matrixMcpRoot(root, targets) {
  const dir = path.join(root, "fixture-mcp")
  mkdirSync(path.join(dir, "artifacts", "runtime-deps", packageJson.version), { recursive: true })
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: packageJson.version, engines: packageJson.engines }))
  writeFileSync(path.join(dir, "artifacts", "runtime-deps", packageJson.version, "support-matrix.json"), JSON.stringify({ targets }))
  return dir
}

test("on a fake Windows layout the bootstrap picks the packed Node, not the newest one", async () => {
  const root = await mkTempRoot("desk-bootstrap-windows-pick-")
  const appData = path.join(root, "AppData", "Roaming")
  const newest = fakeNode(path.join(appData, "nvm", "v25.1.0", "node.exe"), "25.1.0", "141")
  const packed = fakeNode(path.join(appData, "nvm", "v24.9.0", "node.exe"), "24.9.0", "137")
  fakeNode(path.join(appData, "nvm", "v22.18.0", "node.exe"), "22.18.0", "127")
  // With the shipped universal pure-JS pack, every compatible Node is packed so the newest wins.
  const universalSelection = bootstrap.selectNode(machine(root, {
    platform: "win32",
    arch: "x64",
    env: { APPDATA: appData, PATH: "" },
  }))
  assert.deepEqual(universalSelection.packAbis, ["any"])
  assert.equal(universalSelection.node.path, newest)
  assert.equal(universalSelection.node.version, "25.1.0")
  // With platform-specific packs only, the packed ABI still outranks an unpacked newer Node.
  const pinnedMcp = matrixMcpRoot(root, [
    { platform: "win32", arch: "x64", node_abi: "137" },
    { platform: "win32", arch: "x64", node_abi: "147" },
  ])
  const selection = bootstrap.selectNode(machine(root, {
    mcpRoot: pinnedMcp,
    platform: "win32",
    arch: "x64",
    env: { APPDATA: appData, PATH: "" },
  }))
  assert.deepEqual(selection.packAbis, ["137", "147"])
  assert.equal(selection.node.path, packed)
  assert.equal(selection.node.version, "24.9.0")
})

test("on Windows a Node only on the registry's current PATH is found, and the registry is read only when nothing else is", async () => {
  const root = await mkTempRoot("desk-bootstrap-windows-registry-")
  const profile = path.join(root, "profile")
  const registryNode = fakeNode(path.join(root, "tools", "node", "node.exe"), "24.9.0", "137")
  const registry = (env) => {
    // As reg prints them: the machine PATH has no Node, the user PATH names a folder through %USERPROFILE%.
    assert.equal(env.USERPROFILE, profile)
    return bootstrap.parseRegistryPath(`\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    C:\\Windows;%USERPROFILE%\\bin;${path.join(root, "tools", "node")}\r\n\r\n`, env)
  }
  const stale = { env: { PATH: "", USERPROFILE: profile }, platform: "win32", arch: "x64", registryPath: registry }
  assert.equal(bootstrap.selectNode(machine(root, stale)).node.path, registryNode)

  let reads = 0
  const known = fakeNode(path.join(root, "AppData", "Roaming", "nvm", "v22.18.0", "node.exe"), "22.18.0", "127")
  const found = bootstrap.selectNode(machine(root, { ...stale, env: { ...stale.env, APPDATA: path.join(root, "AppData", "Roaming") }, registryPath: (env) => { reads += 1; return registry(env) } }))
  assert.equal(found.node.path, known)
  assert.equal(reads, 0, "a Node the usual places already hold needs no registry read")

  assert.equal(bootstrap.selectNode(machine(root, { ...stale, platform: "linux" })).node, null, "only Windows reads the registry")
  assert.equal(bootstrap.selectNode(machine(root, { ...stale, registryPath: () => [] })).node, null)
})

test("the registry PATH reader expands variables and skips a value reg did not print", () => {
  const env = { USERPROFILE: "C:\\Users\\a", SystemRoot: "C:\\Windows" }
  assert.deepEqual(bootstrap.parseRegistryPath("HKEY\\x\r\n    PATH    REG_SZ    %SystemRoot%\\system32;;%USERPROFILE%\\bin;%UNKNOWN%\\x\r\n", env), ["C:\\Windows\\system32", "C:\\Users\\a\\bin"])
  assert.deepEqual(bootstrap.parseRegistryPath("ERROR: The system was unable to find the specified registry key or value.", env), [])
})

test("the registry read asks reg.exe for the machine and then the user PATH, and keeps each folder once", () => {
  const asked = []
  const answers = {
    "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment": { status: 0, stdout: "\r\n    Path    REG_SZ    C:\\Windows\\system32;C:\\Program Files\\nodejs\r\n" },
    "HKCU\\Environment": { status: 0, stdout: "\r\n    Path    REG_EXPAND_SZ    C:\\Program Files\\nodejs;%USERPROFILE%\\bin\r\n" },
  }
  const dirs = bootstrap.registryPathDirs({ SystemRoot: "D:\\Win", USERPROFILE: "C:\\Users\\a" }, 1234, (file, args, options) => {
    asked.push([file, args[1], options.timeout])
    return answers[args[1]]
  })
  assert.deepEqual(dirs, ["C:\\Windows\\system32", "C:\\Program Files\\nodejs", "C:\\Users\\a\\bin"])
  assert.deepEqual(asked.map(([, key, timeout]) => [key, timeout]), [[Object.keys(answers)[0], 1234], ["HKCU\\Environment", 1234]])
  assert.equal(path.basename(asked[0][0]), "reg.exe")
  const failed = bootstrap.registryPathDirs({}, 1, () => ({ status: 1, stdout: "" }))
  assert.deepEqual(failed, [])
})

test("on Windows, the real registry read runs when no Node is found elsewhere", { skip: process.platform === "win32" ? "a Windows runner's own registry holds a Node" : false }, async () => {
  const root = await mkTempRoot("desk-bootstrap-windows-real-registry-")
  const selection = bootstrap.selectNode(machine(root, { platform: "win32", arch: "x64", env: { PATH: "" } }))
  assert.equal(selection.node, null, "reg.exe is not here, so nothing more is found")
})

// ---- selection ----

test("selection prefers the newest Node whose ABI has a runtime pack, then the newest compatible one", { skip: posixBranchOnly }, async () => {
  const root = await mkTempRoot("desk-bootstrap-select-")
  const home = path.join(root, "home")
  const nvm = (version) => path.join(home, ".nvm", "versions", "node", `v${version}`, "bin", "node")
  const newest = fakeNode(nvm("25.1.0"), "25.1.0", "141")
  const packed = fakeNode(nvm("24.1.0"), "24.1.0", "137")
  fakeNode(nvm("24.2.0"), "24.2.0", "137", { broken: true })
  const olderPacked = fakeNode(nvm("22.18.0"), "22.18.0", "127")
  fakeNode(nvm("22.19.0"), "22.19.0", "127", { broken: true })
  fakeNode(nvm("20.11.1"), "20.11.1", "115")

  // Universal pack accepts any compatible Node on any architecture (including Intel Mac darwin-x64).
  let selection = bootstrap.selectNode(machine(root, { platform: "darwin", arch: "x64" }))
  assert.equal(selection.range, packageJson.engines.node)
  assert.deepEqual(selection.packAbis, ["any"])
  assert.equal(selection.node.path, newest)

  // With platform-specific packs, packed ABIs outrank an unpacked newer Node.
  const pinnedMcp = matrixMcpRoot(root, [
    { platform: "darwin", arch: "arm64", node_abi: "127" },
    { platform: "darwin", arch: "arm64", node_abi: "137" },
  ])
  selection = bootstrap.selectNode(machine(root, { mcpRoot: pinnedMcp }))
  assert.equal(selection.range, packageJson.engines.node)
  assert.deepEqual(selection.packAbis, ["127", "137"])
  assert.equal(selection.node.path, packed, "a broken 24.2.0 is skipped; 24.1.0 has a pack; 25.1.0 does not")

  selection = bootstrap.selectNode(machine(root, {
    mcpRoot: pinnedMcp,
    probe: (file) => file === packed ? null : probeFixtureNode(file, {}, FAKE_PROBE_TIMEOUT_MS),
  }))
  assert.equal(selection.node.path, olderPacked, "Node 22 remains supported when packed Node 24 binaries cannot run")

  // No packed ABI installed: the newest compatible Node.
  selection = bootstrap.selectNode(machine(root, { mcpRoot: pinnedMcp, arch: "x64", platform: "sunos" }))
  assert.equal(selection.node.path, nvm("25.1.0"))

  // A major the bootstrap has no ABI for, and a path with no version, are asked.
  const unknown = fakeNode(path.join(root, "path-bin", "node"), "27.0.0", "127")
  selection = bootstrap.selectNode(machine(root, { env: { PATH: path.join(root, "path-bin") } }))
  assert.equal(realpathSync.native(selection.node.path), realpathSync.native(unknown))
  assert.equal(selection.node.abi, "127")
})

test("selection keeps the running Node on a tie and never probes it", async () => {
  const root = await mkTempRoot("desk-bootstrap-current-")
  fakeNode(path.join(root, "home", ".nvm", "versions", "node", "v22.18.0", "bin", "node"), "22.18.0", "127")
  const probed = []
  const selection = bootstrap.selectNode(machine(root, {
    current: { path: "/running/node", version: "v22.18.0", abi: "127" },
    probe: (file) => { probed.push(file); return null },
  }))
  assert.equal(selection.node.current, true)
  assert.equal(selection.node.path, "/running/node")
  assert.deepEqual(probed, [])
})

test("the same binary reached through two paths is considered once, and a probe that fails drops it", { skip: posixBranchOnly }, async () => {
  const root = await mkTempRoot("desk-bootstrap-dedupe-")
  const real = fakeNode(path.join(root, "home", ".nvm", "versions", "node", "v22.18.0", "bin", "node"), "22.18.0", "127")
  mkdirSync(path.join(root, "link-bin"))
  symlinkSync(real, path.join(root, "link-bin", "node"))
  fakeNode(path.join(root, "odd-bin", "node"), "x", "y")
  const probes = []
  const selection = bootstrap.selectNode(machine(root, {
    env: { PATH: [path.join(root, "link-bin"), path.join(root, "odd-bin")].join(":") },
    probe: (file, timeoutMs) => { probes.push(file); assert.ok(timeoutMs > 0 && timeoutMs <= 3000); return probeFixtureNode(file, {}, FAKE_PROBE_TIMEOUT_MS) },
  }))
  assert.equal(realpathSync.native(selection.node.path), realpathSync.native(path.join(root, "link-bin", "node")))
  assert.deepEqual(probes.map((file) => realpathSync.native(file)), [path.join(root, "odd-bin", "node"), path.join(root, "link-bin", "node")].map((file) => realpathSync.native(file)))
  assert.equal(bootstrap.probeNode(path.join(root, "missing-node"), {}, 1000), null)
})

test("no compatible Node gives no selection", async () => {
  const root = await mkTempRoot("desk-bootstrap-none-")
  fakeNode(path.join(root, "home", ".nvm", "versions", "node", "v18.20.4", "bin", "node"), "18.20.4", "108")
  const selection = bootstrap.selectNode(machine(root))
  assert.equal(selection.node, null)
})

// ---- the install command ----

test("the install command installs the Node major Desk ships a runtime pack for, per platform", async () => {
  const root = await mkTempRoot("desk-bootstrap-fix-")
  const brewBin = path.join(root, "brew-bin")
  fakeNode(path.join(brewBin, "brew"), "0.0.0", "0")
  assert.equal(bootstrap.packedMajor(["127"]), "22")
  assert.equal(bootstrap.packedMajor(["115", "127", "999"]), "22")
  assert.equal(bootstrap.packedMajor(["137"]), "24")
  assert.equal(bootstrap.packedMajor(["137", "147"]), "26")
  assert.equal(bootstrap.packedMajor(["999"]), null)
  assert.equal(bootstrap.packedMajor([]), null)

  // Windows: single commands that Windows PowerShell 5.1 accepts, and no `nvm use`.
  const windows = [
    [{ NVM_HOME: "C:\\nvm" }, "24", "nvm install 24"],
    [{ NVM_HOME: "C:\\nvm" }, null, "nvm install lts"],
    [{}, "24", "winget install --id OpenJS.NodeJS.LTS --exact --accept-source-agreements --accept-package-agreements"],
    [{}, null, "winget install --id OpenJS.NodeJS.LTS --exact --accept-source-agreements --accept-package-agreements"],
    [{}, "22", "winget install --id OpenJS.NodeJS.22 --exact --accept-source-agreements --accept-package-agreements"],
  ]
  for (const [env, major, expected] of windows) {
    const command = bootstrap.installCommand({ platform: "win32", env, homeDir: root, major })
    assert.equal(command, expected)
    assert.doesNotMatch(command, /&&|nvm use/u)
  }

})

// The macOS and Linux half is skipped on Windows for the reason given at posixBranchOnly.
test("the install command on macOS and Linux prefers an existing nvm, then Homebrew, then a fresh nvm", { skip: posixBranchOnly }, async () => {
  const root = await mkTempRoot("desk-bootstrap-fix-")
  const brewBin = path.join(root, "brew-bin")
  fakeNode(path.join(brewBin, "brew"), "0.0.0", "0")
  // macOS and Linux: an existing nvm first, then Homebrew, then a fresh nvm.
  const nvmDir = path.join(root, "nvm dir")
  mkdirSync(nvmDir)
  writeFileSync(path.join(nvmDir, "nvm.sh"), "# nvm\n")
  assert.equal(bootstrap.installCommand({ platform: "linux", env: { NVM_DIR: nvmDir, PATH: brewBin }, homeDir: root, major: "22" }), `. "${path.posix.join(nvmDir, "nvm.sh")}" && nvm install 22`)
  assert.equal(bootstrap.installCommand({ platform: "darwin", env: { PATH: brewBin }, homeDir: root, major: "22" }), "brew install node@22")
  assert.equal(bootstrap.installCommand({ platform: "darwin", env: { PATH: brewBin }, homeDir: root, major: null }), "brew install node")
  mkdirSync(path.join(root, ".nvm"))
  writeFileSync(path.join(root, ".nvm", "nvm.sh"), "# nvm\n")
  assert.equal(bootstrap.installCommand({ platform: "linux", env: {}, homeDir: root, major: null }), `. "${path.posix.join(root, ".nvm", "nvm.sh")}" && nvm install --lts`)
  assert.match(
    bootstrap.installCommand({ platform: "linux", env: {}, homeDir: path.join(root, "nobody"), major: "22" }),
    /^curl -fsSL https:\/\/raw\.githubusercontent\.com\/nvm-sh\/nvm\/v[0-9.]+\/install\.sh \| bash && \. "\$HOME\/\.nvm\/nvm\.sh" && nvm install 22$/u,
  )
  assert.match(bootstrap.installCommand({ platform: "linux", env: {}, homeDir: "", major: null }), /nvm install --lts$/u)
})

// ---- the degraded responder ----

test("with no compatible Node the bootstrap serves the MCP handshake itself and names the fix", async () => {
  const root = await mkTempRoot("desk-bootstrap-responder-")
  const input = new PassThrough()
  const output = new PassThrough()
  const read = collect(output)
  const errors = []
  const running = bootstrap.run({
    ...machine(root),
    args: [],
    stdin: input,
    stdout: output,
    stderr: { write: (text) => errors.push(text) },
  })
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n\nnot json\r\n`)
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\r\n`)
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "three", method: "tools/list" })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "desk_status", arguments: { id: 9 } } })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "task_create" } })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "browser", method: "tools/call", params: { name: "browser_context", arguments: { action: "open" } } })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call" })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "resources/list" })}\n`)
  input.end(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "initialize" }))
  await running
  const [init, parseError, ping, list, status, gated, browser, nameless, unknown, lastInit] = read()
  assert.deepEqual(toolPayload(browser), toolPayload(gated), "no browser process is started in a Node that cannot run it")
  assert.equal(parseError.error.code, -32700)
  assert.equal(init.result.protocolVersion, "2025-03-26")
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: true } })
  assert.equal(init.result.serverInfo.name, "desk-mcp-bootstrap")
  assert.match(init.result.instructions, /Node\.js/u)
  assert.deepEqual(ping.result, {})
  assert.equal(list.id, "three")
  assert.deepEqual(list.result.tools.map((tool) => tool.name), SERVED_NAMES)
  // The degraded server (no compatible Node) is the one place a tool is listed
  // without its declared schema (review of #51, N4): it cannot load the ESM
  // schemas, and every call answers with the reason and the fix whatever its
  // arguments, so each tool says it is unavailable and accepts any input, so a
  // host never refuses the call that would show the fix.
  // The browser tools come from the bootstrap with their own schemas; without a Node their calls get the same answer.
  for (const tool of list.result.tools.slice(0, TOOL_NAMES.length)) {
    assert.deepEqual(tool.inputSchema, { type: "object", properties: {}, additionalProperties: true })
    assert.match(tool.description, /^Unavailable until Desk can start\. Call desk_status for the reason and the fix\.$/u)
  }
  for (const tool of list.result.tools) assert.equal(tool.inputSchema.type, "object")
  const payload = toolPayload(status)
  assert.equal(status.result.isError, false)
  assert.equal(payload.status, "degraded")
  assert.equal(payload.state, "degraded:node_missing")
  assert.equal(payload.code, "node_missing")
  assert.equal(payload.required_node, packageJson.engines.node)
  assert.equal(payload.running_node, "v16.20.2")
  assert.equal(payload.recommended_node_major, null)
  assert.match(payload.fix, /nvm install --lts|brew install node/u)
  assert.match(payload.fix, /^Run `.+` in a shell, then reconnect the Desk MCP server/u)
  assert.equal(gated.result.isError, true)
  assert.deepEqual(toolPayload(gated), payload)
  assert.equal(nameless.result.isError, true)
  assert.equal(unknown.error.code, -32601)
  assert.equal(lastInit.result.protocolVersion, "2025-06-18")
  assert.match(errors.join(""), /no Node satisfies/u)

  // With a platform-specific matrix (not universal), node_missing names the recommended Node major.
  const pinnedInput = new PassThrough()
  const pinnedOutput = new PassThrough()
  const pinnedRead = collect(pinnedOutput)
  const pinnedMcp = matrixMcpRoot(root, [{ platform: "darwin", arch: "arm64", node_abi: "137" }])
  const pinnedRun = bootstrap.run({
    ...machine(root, { mcpRoot: pinnedMcp }),
    args: [],
    stdin: pinnedInput,
    stdout: pinnedOutput,
    stderr: { write: () => {} },
  })
  pinnedInput.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "desk_status" } })}\n`)
  await pinnedRun
  const [pinnedStatus] = pinnedRead()
  const pinnedPayload = toolPayload(pinnedStatus)
  assert.equal(pinnedPayload.recommended_node_major, "24")
  assert.match(pinnedPayload.summary, /ideally Node 24/u)
  assert.match(pinnedPayload.fix, /nvm install 24|brew install node@24/u)
})

test("the degraded responder never crashes on a line that is valid JSON but not a request object: null, a boolean, a number, an array, a bare string", async () => {
  const root = await mkTempRoot("desk-bootstrap-nonobject-")
  const input = new PassThrough()
  const output = new PassThrough()
  const read = collect(output)
  const running = bootstrap.run({ ...machine(root), args: [], stdin: input, stdout: output, stderr: { write: () => {} } })
  for (const value of [null, true, 42, [], "hi"]) input.write(`${JSON.stringify(value)}\n`)
  input.end()
  await running
  const responses = read()
  assert.equal(responses.length, 5)
  for (const response of responses) {
    assert.deepEqual(response, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } })
  }
})

test("the responder stops cleanly when stdin fails", async () => {
  const input = new EventEmitter()
  input.setEncoding = () => {}
  const running = bootstrap.serveDegraded({ stdin: input, stdout: { write() {} }, payload: { summary: "s", fix: "f" } })
  input.emit("error", new Error("closed"))
  await running
})

// ---- running index.js ----

test("when the running Node is the best choice, index.js runs in this process", async () => {
  const root = await mkTempRoot("desk-bootstrap-inprocess-")
  const calls = []
  await bootstrap.run({
    ...machine(root, { current: { path: "/running/node", version: "v22.18.0", abi: "127" } }),
    args: ["--root", "/desk"],
    importIndex: (file, args) => { calls.push([file, args]) },
  })
  assert.deepEqual(calls, [[indexPath, ["--root", "/desk"]]])
})

test("importIndex loads index.js as an ES module and starts it through its entrypoint guard", async () => {
  const root = await mkTempRoot("desk-bootstrap-import-")
  const fixture = path.join(root, "index.js")
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }))
  writeFileSync(fixture, [
    "export const calls = []",
    "export async function main(options) { calls.push(['main', options.argv, options.crashHandlers, typeof options.onClosed]) }",
    "export function runIfEntrypoint(options) { calls.push(['guard', options.argv[1]]); if (options.argv[1].endsWith('failed.js')) return options.startDiagnostic({ error: 'no' }); return options.launch({ onClosed: () => {}, crashHandlers: true }) }",
    "export function startStartupExceptionDiagnostic(options) { calls.push(['diagnostic', options]) }",
    "",
  ].join("\n"))
  await bootstrap.importIndex(fixture, ["--x"])
  const loaded = await import(pathToFileURL(fixture).href)
  // The guard's options reach main: Desk in bootstrap's own process installs the crash handlers and exits when the host closes stdin, like index.js run directly.
  assert.deepEqual(loaded.calls, [["guard", fixture], ["main", ["--x"], true, "function"]])

  // When Desk fails to start, its diagnostic answers on the same streams.
  const failed = path.join(root, "failed.js")
  copyFileSync(fixture, failed)
  await bootstrap.importIndex(failed, [], { input: "in", output: "out" })
  const { calls } = await import(pathToFileURL(failed).href)
  assert.deepEqual(calls, [["guard", failed], ["diagnostic", { error: "no", input: "in", output: "out" }]])
})

test("an index.js that cannot load is served as a degraded state, never a crash", async () => {
  const root = await mkTempRoot("desk-bootstrap-import-fail-")
  const input = new PassThrough()
  const output = new PassThrough()
  const read = collect(output)
  const errors = []
  const running = bootstrap.run({
    ...machine(root, { current: { path: "/running/node", version: "v22.18.0", abi: "127" } }),
    args: [],
    stdin: input,
    stdout: output,
    stderr: { write: (text) => errors.push(text) },
    importIndex: () => Promise.reject(new Error("index.js is broken")),
  })
  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "desk_status", arguments: { detail: true } } })}\n`)
  await running
  const payload = toolPayload(read()[0])
  assert.equal(payload.state, "degraded:bootstrap_failed")
  assert.match(payload.summary, /index\.js is broken/u)
  assert.match(errors.join(""), /could not start index\.js: index\.js is broken/u)

  const stdin = new PassThrough()
  const again = bootstrap.run({
    ...machine(root, { current: { path: "/running/node", version: "v22.18.0", abi: "127" } }),
    args: [],
    stdin,
    stdout: new PassThrough(),
    stderr: { write: (text) => errors.push(text) },
    importIndex: () => Promise.reject("not an Error"),
  })
  stdin.end()
  await again
  assert.match(errors.join(""), /could not start index\.js: not an Error/u)
})

function fakeChild() {
  const child = new EventEmitter()
  child.stdin = Object.assign(new EventEmitter(), { write() {}, end() {} })
  child.stdout = new PassThrough()
  child.killed = []
  child.kill = (signal) => { child.killed.push(signal) }
  return child
}

test("the browser process runs in this Node when it can, and otherwise in the Node chosen for Desk", async () => {
  const root = await mkTempRoot("desk-bootstrap-browser-node-")
  const chosen = fakeNode(path.join(root, "home", ".nvm", "versions", "node", "v22.18.0", "bin", "node"), "22.18.0", "127")
  const running = fakeNode(path.join(root, "current", "node"), "16.20.2", "93")
  const start = async (current) => {
    const stdin = new PassThrough()
    const commands = []
    bootstrap.run({
      ...machine(root, { current, env: { PATH: "", DESK_MCP_IDLE_MS: "0" } }), args: [], stdin, stdout: new PassThrough(), stderr: { write: () => {} },
      importIndex: (file, args, streams) => { streams.input.on("data", () => {}); return new Promise(() => {}) },
      spawn: (command, args) => { if (args[0].endsWith("web.cjs")) commands.push(command); return Object.assign(fakeChild(), { pid: 7 }) },
    })
    await new Promise((resolve) => setImmediate(resolve))
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_context", arguments: {} } })}\n`)
    await new Promise((resolve) => setImmediate(resolve))
    stdin.end()
    return commands
  }
  assert.deepEqual(await start({ path: running, version: "v16.20.2", abi: "93" }), [chosen])
  assert.deepEqual(await start({ path: running, version: "v22.18.0", abi: "127" }), [running])
})

test("another Node runs index.js under the idle proxy by default, and directly, behind the browser tools, when DESK_MCP_IDLE_MS=0", async () => {
  const root = await mkTempRoot("desk-bootstrap-reexec-")
  const chosen = fakeNode(path.join(root, "home", ".nvm", "versions", "node", "v22.18.0", "bin", "node"), "22.18.0", "127")
  const proxySpawns = []
  const proxyChild = fakeChild()
  const proxyStdin = new PassThrough()
  bootstrap.run({
    ...machine(root),
    args: ["--root", "/desk"],
    stdin: proxyStdin,
    stdout: new PassThrough(),
    stderr: { write() {} },
    spawn: (file, argv, options) => { proxySpawns.push([file, argv, options.stdio]); return proxyChild },
    signals: new EventEmitter(),
    setTimer: () => 1,
    clearTimer() {},
    exit() {},
    kill() {},
  })
  assert.deepEqual(proxySpawns, [[chosen, ["--max-semi-space-size=4", indexPath, "--root", "/desk"], ["pipe", "pipe", "inherit", "ipc"]]])

  const signals = new EventEmitter()
  const exits = []
  const kills = []
  const spawns = []
  const child = Object.assign(fakeChild(), { pid: 4242, stdin: new PassThrough() })
  const directInput = new PassThrough()
  const directOutput = new PassThrough()
  const answers = collect(directOutput)
  bootstrap.run({
    ...machine(root, { env: { PATH: "", DESK_MCP_IDLE_MS: "0" } }),
    args: ["--root", "/desk"],
    stdin: directInput,
    stdout: directOutput,
    spawn: (file, argv, options) => { spawns.push([file, argv, options.stdio]); return child },
    signals,
    exit: (code) => exits.push(code),
    kill: (pid, signal) => kills.push([pid, signal]),
  })
  assert.deepEqual(spawns, [[chosen, [indexPath, "--root", "/desk"], ["pipe", "pipe", "inherit"]]])
  directInput.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n')
  await new Promise((resolve) => child.stdin.once("data", resolve))
  child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"note"}]}}\n')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(answers()[0].result.tools.map((tool) => tool.name), ["note", "browser_context", "browser_command"])
  signals.emit("SIGTERM")
  signals.emit("SIGINT")
  assert.deepEqual(child.killed, ["SIGTERM", "SIGINT"])
  child.stdin.emit("error", new Error("EPIPE"))
  child.emit("exit", 3, null)
  child.emit("close", 3, null)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(exits, [3])
  assert.equal(signals.listenerCount("SIGTERM"), 0)

  const second = fakeChild()
  bootstrap.run({
    ...machine(root, { env: { PATH: "", DESK_MCP_IDLE_MS: "0" } }),
    args: [],
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    spawn: () => second,
    signals,
    exit: (code) => exits.push(code),
    kill: (pid, signal) => kills.push([pid, signal]),
  })
  second.emit("exit", null, "SIGKILL")
  second.emit("close", null, "SIGKILL")
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(kills, [[process.pid, "SIGKILL"]])

  // Something the child started can hold its output open past the wait; closing later ends nothing twice.
  const third = fakeChild()
  const ended = bootstrap.run({
    ...machine(root, { env: { PATH: "", DESK_MCP_IDLE_MS: "0" } }), args: [], stdin: new PassThrough(), stdout: new PassThrough(), spawn: () => third, signals, kill() {},
    exit: (code) => exits.push(code),
  })
  third.emit("exit", 4, null)
  await ended
  third.emit("close", 4, null)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(exits, [3, 4])
})

test("a Node that cannot be spawned falls back to the degraded responder under both idle-proxy and idle-off paths", async () => {
  const root = await mkTempRoot("desk-bootstrap-spawn-fail-")
  fakeNode(path.join(root, "home", ".nvm", "versions", "node", "v22.18.0", "bin", "node"), "22.18.0", "127")
  for (const env of [{ PATH: "" }, { PATH: "", DESK_MCP_IDLE_MS: "0" }]) {
    const child = fakeChild()
    const input = new PassThrough()
    const output = new PassThrough()
    const read = collect(output)
    const errors = []
    const signals = new EventEmitter()
    const running = bootstrap.run({
      ...machine(root, { env }),
      args: [],
      spawn: () => child,
      signals,
      setTimer: () => 1,
      clearTimer() {},
      stdin: input,
      stdout: output,
      stderr: { write: (text) => errors.push(text) },
    })
    // A line written before the async spawn error arrives is still answered by the degraded responder.
    if (!env.DESK_MCP_IDLE_MS) input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" })}\n`)
    child.emit("error", new Error("spawn EACCES"))
    assert.equal(signals.listenerCount("SIGTERM"), 0)
    input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "desk_status", arguments: { detail: true } } })}\n`)
    await running
    const responses = read()
    if (!env.DESK_MCP_IDLE_MS) assert.deepEqual(responses[0], { jsonrpc: "2.0", id: 0, result: {} })
    const payload = toolPayload(responses.at(-1))
    assert.equal(payload.state, "degraded:node_spawn_failed")
    assert.match(payload.summary, /spawn EACCES/u)
  }
})

test("run() fills every option from the real process when none are given", async () => {
  const calls = []
  await bootstrap.run({
    importIndex: (file, args) => { calls.push([file, args]) },
    env: { PATH: path.dirname(process.execPath), HOME: "/nonexistent", DESK_NODE_SYSTEM_PREFIX: "/nonexistent-prefix" },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], indexPath)
  assert.deepEqual(calls[0][1], process.argv.slice(2))
})

// ---- spawned: real Node releases ----

async function spawnBootstrap(node, fixture, pathDirs) {
  return runHandshake({
    command: node,
    args: [bootstrapPath],
    cwd: fixture.root,
    env: isolatedEnv(fixture, { PATH: [...pathDirs, "/usr/bin", "/bin"].join(":") }),
  })
}

test("Node 16 running the bootstrap starts Desk on a packed Node found on PATH", {
  skip: nodes.has(16) ? false : "no Node 16 is installed here",
}, async (t) => {
  const fixture = await makeIsolatedHome("desk-bootstrap-16-")
  removeFixture(t, fixture.root)
  const result = await spawnBootstrap(nodes.get(16).executable, fixture, [path.dirname(nodes.get(16).executable), path.dirname(process.execPath)])
  recordHandshake(t, result, "Node 16 via a packed Node on PATH")
  assert.ok(result.handshakeMs < HANDSHAKE_BUDGET_MS, `handshake took ${result.handshakeMs} ms; stderr: ${result.stderr}`)
  assert.equal(result.initialize.result.serverInfo.name, "desk-mcp")
  assert.deepEqual(result.tools.result.tools.map((tool) => tool.name), SERVED_NAMES)
  assert.equal(result.status.result.isError, undefined, JSON.stringify(result.status))
})

test("Node 16 alone gets the bootstrap's own degraded:node_missing handshake", {
  skip: nodes.has(16) ? false : "no Node 16 is installed here",
}, async (t) => {
  const fixture = await makeIsolatedHome("desk-bootstrap-16-alone-")
  removeFixture(t, fixture.root)
  const result = await spawnBootstrap(nodes.get(16).executable, fixture, [path.dirname(nodes.get(16).executable)])
  recordHandshake(t, result, "Node 16 alone")
  assert.ok(result.handshakeMs < HANDSHAKE_BUDGET_MS, `handshake took ${result.handshakeMs} ms; stderr: ${result.stderr}`)
  assert.equal(result.initialize.result.serverInfo.name, "desk-mcp-bootstrap")
  assert.deepEqual(result.tools.result.tools.map((tool) => tool.name), SERVED_NAMES)
  assert.equal(toolPayload(result.status).state, "degraded:node_missing")
  assert.match(result.stderr, /no Node satisfies/u)
})

for (const major of [20, 24]) {
  test(`Node ${major} running the bootstrap starts Desk in one hop`, {
    skip: nodes.has(major) ? false : `no Node ${major} is installed here`,
  }, async (t) => {
    const fixture = await makeIsolatedHome(`desk-bootstrap-${major}-`)
    removeFixture(t, fixture.root)
    const result = await spawnBootstrap(nodes.get(major).executable, fixture, [path.dirname(nodes.get(major).executable), path.dirname(process.execPath)])
    recordHandshake(t, result, `Node ${major} in one hop`)
    assert.ok(result.handshakeMs < HANDSHAKE_BUDGET_MS, `handshake took ${result.handshakeMs} ms; stderr: ${result.stderr}`)
    assert.equal(result.initialize.result.serverInfo.name, "desk-mcp")
    assert.equal(result.status.result.isError, undefined, JSON.stringify(result.status))
  })
}

test("the bootstrap passes the chosen Node's exit code through", {
  skip: process.platform === "win32" ? "fake nodes are POSIX shell scripts" : false,
}, async () => {
  const root = await mkTempRoot("desk-bootstrap-exit-")
  const mcp = path.join(root, "mcp")
  mkdirSync(mcp)
  copyFileSync(bootstrapPath, path.join(mcp, "bootstrap.cjs"))
  copyIdleProxy(mcp)
  writeFileSync(path.join(mcp, "package.json"), JSON.stringify({ version: "0.0.0", engines: { node: ">=30" } }))
  fakeNode(path.join(root, "home", ".nvm", "versions", "node", "v30.1.0", "bin", "node"), "30.1.0", "999", { label: "nvm-v30", exitCode: 7 })
  const result = spawnSync(process.execPath, [path.join(mcp, "bootstrap.cjs"), "--root", "a b"], {
    encoding: "utf8",
    env: { HOME: path.join(root, "home"), PATH: "/usr/bin:/bin", DESK_NODE_SYSTEM_PREFIX: path.join(root, "none"), DESK_MCP_IDLE_MS: "0", NODE_OPTIONS: "" },
  })
  assert.equal(result.status, 7, result.stderr)
  assert.equal(result.stdout, `ran nvm-v30 [${path.join(mcp, "index.js")}] [--root] [a b]\n`)
})

test("native: the bootstrap completes the MCP handshake on this host", async (t) => {
  const fixture = await makeIsolatedHome("desk-bootstrap-native-")
  removeFixture(t, fixture.root)
  // The host's PATH stays visible so that an older Node started by the host (CI runs this under Node 20 on Windows too) can find the packed one; HOME and the per-user folders are still temporary.
  const hostPath = process.platform === "win32" ? `${path.dirname(process.execPath)};${process.env.PATH ?? process.env.Path ?? ""}` : `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`
  const env = isolatedEnv(fixture, { PATH: hostPath })
  const result = await runHandshake({ command: process.execPath, args: [bootstrapPath], cwd: fixture.root, env, timeoutMs: 60000 })
  const abis = bootstrap.packAbis(mcpRoot, packageJson.version, process.platform, process.arch)
  const packed = abis.includes("any") || abis.includes(process.versions.modules)
  recordHandshake(t, result, `${process.platform} ${process.version} (${packed ? "packed, in-process" : "no pack, re-exec"})`)
  assert.equal(result.initialize.result.serverInfo.name, "desk-mcp", result.stderr)
  assert.ok(result.handshakeMs < HANDSHAKE_BUDGET_MS, `handshake took ${result.handshakeMs} ms; stderr: ${result.stderr}`)
  assert.deepEqual(result.tools.result.tools.map((tool) => tool.name), SERVED_NAMES)
  assert.equal(result.status.result.isError, undefined, JSON.stringify(result.status))
})

// ---- every Desk MCP entry point goes through the bootstrap ----

const pluginRoot = path.resolve(mcpRoot, "..")

test("the Claude and Copilot MCP configs launch node with the bootstrap", () => {
  const claude = JSON.parse(readFileSync(path.join(pluginRoot, ".mcp.claude-codex.json"), "utf8")).mcpServers.desk
  assert.equal(claude.command, "node")
  assert.equal(claude.args[0], "-e")
  // Claude Code expands ${VAR} in args; the inline launcher must not contain that form, and it must parse on very old Node too.
  assert.doesNotMatch(claude.args[1], /\$\{|=>|`|\?\.|\blet\s|\bconst\s/u)
  assert.deepEqual(claude.env, { DESK_PLUGIN_ROOT: "${CLAUDE_PLUGIN_ROOT}" })
  const copilot = JSON.parse(readFileSync(path.join(pluginRoot, ".mcp.copilot.json"), "utf8")).mcpServers.desk
  assert.equal(copilot.command, "node")
  assert.deepEqual(copilot.args, ["${COPILOT_PLUGIN_ROOT}/mcp/bootstrap.cjs"])
})

test("the Claude inline launcher finds the plugin through DESK_PLUGIN_ROOT or the working directory", {
  skip: process.platform === "win32" ? "fake nodes are POSIX shell scripts" : false,
}, async () => {
  const claude = JSON.parse(readFileSync(path.join(pluginRoot, ".mcp.claude-codex.json"), "utf8")).mcpServers.desk
  const root = await mkTempRoot("desk-bootstrap-claude-")
  const plugin = path.join(root, "plugin")
  mkdirSync(path.join(plugin, "mcp"), { recursive: true })
  copyFileSync(bootstrapPath, path.join(plugin, "mcp", "bootstrap.cjs"))
  copyIdleProxy(path.join(plugin, "mcp"))
  writeFileSync(path.join(plugin, "mcp", "package.json"), JSON.stringify({ version: "0.0.0", engines: { node: ">=30" } }))
  fakeNode(path.join(root, "home", ".nvm", "versions", "node", "v30.1.0", "bin", "node"), "30.1.0", "999", { label: "nvm-v30" })
  const env = { HOME: path.join(root, "home"), PATH: "/usr/bin:/bin", DESK_NODE_SYSTEM_PREFIX: path.join(root, "none"), DESK_MCP_IDLE_MS: "0", NODE_OPTIONS: "" }
  const expected = `ran nvm-v30 [${path.join(plugin, "mcp", "index.js")}]\n`
  const viaEnv = spawnSync(process.execPath, claude.args, { cwd: root, encoding: "utf8", env: { ...env, DESK_PLUGIN_ROOT: plugin } })
  assert.equal(viaEnv.stdout, expected, viaEnv.stderr)
  const viaCwd = spawnSync(process.execPath, claude.args, { cwd: plugin, encoding: "utf8", env: { ...env, DESK_PLUGIN_ROOT: "${CLAUDE_PLUGIN_ROOT}" } })
  assert.equal(viaCwd.stdout.replace(realpathSync(plugin), plugin), expected, viaCwd.stderr)
})

for (const major of [16, 22]) {
  test(`the Claude inline launcher still completes a handshake on Node ${major} when it cannot find the plugin`, {
    skip: nodes.has(major) ? false : `no Node ${major} is installed here`,
  }, async () => {
    const claude = JSON.parse(readFileSync(path.join(pluginRoot, ".mcp.claude-codex.json"), "utf8")).mcpServers.desk
    const cwd = await mkTempRoot("desk-no-plugin-cwd-")
    const result = spawnSync(nodes.get(major).executable, claude.args, {
      cwd,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", DESK_PLUGIN_ROOT: "${CLAUDE_PLUGIN_ROOT}", NODE_OPTIONS: "" },
      input: [
        { method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "c", version: "1" } }, jsonrpc: "2.0", id: 0 },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { method: "ping", jsonrpc: "2.0", id: 1 },
        { method: "tools/list", jsonrpc: "2.0", id: 2 },
        { method: "tools/call", params: { name: "desk_status", arguments: { detail: true } }, jsonrpc: "2.0", id: 3 },
        { method: "prompts/list", jsonrpc: "2.0", id: "p" },
        { method: "initialize", jsonrpc: "2.0", id: 4 },
      ].map((message) => JSON.stringify(message)).join("\n") + "\nnot json\n",
    })
    assert.equal(result.status, 0, result.stderr)
    const [init, ping, list, status, unknown, bare] = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line))
    assert.equal(init.id, 0)
    assert.equal(init.result.protocolVersion, "2025-03-26")
    assert.deepEqual(ping.result, {})
    assert.deepEqual(list.result.tools.map((tool) => tool.name), SERVED_NAMES)
    assert.deepEqual(init.result.capabilities, { tools: { listChanged: true } })
    assert.equal(JSON.parse(status.result.content[0].text).state, "degraded:plugin_root_missing")
    assert.equal(status.result.isError, false)
    assert.equal(unknown.error.code, -32601)
    assert.equal(bare.result.protocolVersion, "2025-06-18")
  })
}

test("the bootstrap's tool list matches the server's", () => {
  assert.deepEqual(bootstrap.TOOL_NAMES, TOOL_NAMES)
})

// ---- degrade, never die: failures inside the bootstrap ----

test("a spawn that throws synchronously is served as node_spawn_failed under both idle-proxy and idle-off paths", async () => {
  const root = await mkTempRoot("desk-bootstrap-spawn-throw-")
  fakeNode(path.join(root, "home", ".nvm", "versions", "node", "v22.18.0", "bin", "node"), "22.18.0", "127")
  for (const env of [{ PATH: "" }, { PATH: "", DESK_MCP_IDLE_MS: "0" }]) {
    const input = new PassThrough()
    const output = new PassThrough()
    const read = collect(output)
    const running = bootstrap.run({
      ...machine(root, { env }),
      args: [],
      spawn: () => { throw Object.assign(new Error("spawn EPERM"), { code: "EPERM" }) },
      signals: new EventEmitter(),
      stdin: input,
      stdout: output,
      stderr: { write() {} },
    })
    input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "desk_status", arguments: { detail: true } } })}\n`)
    await running
    assert.equal(toolPayload(read()[0]).state, "degraded:node_spawn_failed")
  }
})

test("anything that throws while picking a Node is served as bootstrap_failed", { skip: posixBranchOnly }, async () => {
  const root = await mkTempRoot("desk-bootstrap-throw-")
  fakeNode(path.join(root, "path-bin", "node"), "22.18.0", "127")
  const input = new PassThrough()
  const output = new PassThrough()
  const read = collect(output)
  const errors = []
  const running = bootstrap.run({
    ...machine(root, { env: { PATH: path.join(root, "path-bin") } }),
    args: [],
    probe: () => { throw new Error("probe exploded") },
    stdin: input,
    stdout: output,
    stderr: { write: (text) => errors.push(text) },
  })
  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "desk_status", arguments: { detail: true } } })}\n`)
  await running
  const payload = toolPayload(read()[0])
  assert.equal(payload.state, "degraded:bootstrap_failed")
  assert.match(payload.summary, /probe exploded/u)
  assert.match(errors.join(""), /bootstrap failed before it could start Desk: probe exploded/u)
})

test("an error event from a child that did start never starts a second responder", async () => {
  const root = await mkTempRoot("desk-bootstrap-late-error-")
  fakeNode(path.join(root, "home", ".nvm", "versions", "node", "v22.18.0", "bin", "node"), "22.18.0", "127")
  for (const env of [{ PATH: "" }, { PATH: "", DESK_MCP_IDLE_MS: "0" }]) {
    const child = fakeChild()
    child.pid = 4242
    const errors = []
    const exits = []
    const stdin = new PassThrough()
    const running = bootstrap.run({
      ...machine(root, { env }),
      args: [],
      spawn: () => child,
      signals: new EventEmitter(),
      setTimer: () => 1,
      clearTimer() {},
      stdin,
      stdout: { write: () => { throw new Error("the bootstrap must not write while the child serves") } },
      stderr: { write: (text) => errors.push(text) },
      exit: (code) => exits.push(code),
    })
    child.emit("error", new Error("kill EPERM"))
    if (env.DESK_MCP_IDLE_MS === "0") {
      child.emit("exit", 0, null)
      await running
      assert.deepEqual(exits, [0])
    } else {
      stdin.end()
      await new Promise((resolve) => setImmediate(resolve))
      child.emit("exit", 0, null)
      assert.deepEqual(exits, [0])
    }
    assert.match(errors.join(""), /kill EPERM/u)
  }
})

test("probes share a 3 s budget and version-manager shims on PATH are never run", { skip: posixBranchOnly }, async () => {
  const root = await mkTempRoot("desk-bootstrap-budget-")
  // Unversioned PATH binaries have to be probed; the clock jumps 2 s per probe.
  for (const name of ["a", "b", "c"]) fakeNode(path.join(root, name, "node"), "22.18.0", "127")
  fakeNode(path.join(root, "home", ".nvm", "versions", "node", "v20.11.1", "bin", "node"), "20.11.1", "115")
  let clock = 0
  const probed = []
  const selection = bootstrap.selectNode(machine(root, {
    env: { PATH: ["a", "b", "c"].map((name) => path.join(root, name)).join(":") },
    now: () => clock,
    probe: (file, timeoutMs) => { probed.push([file, timeoutMs]); clock += 2000; return probeFixtureNode(file, {}, FAKE_PROBE_TIMEOUT_MS) },
  }))
  assert.deepEqual(probed.map(([file]) => path.basename(path.dirname(file))), ["a", "b"])
  assert.deepEqual(probed.map(([, timeoutMs]) => timeoutMs), [3000, 1000])
  // Once the budget is spent, the choice is not probed again.
  assert.equal(realpathSync.native(selection.node.path), realpathSync.native(path.join(root, "a", "node")))

  const shims = await mkTempRoot("desk-bootstrap-shims-")
  const home = path.join(shims, "home")
  const voltaShim = fakeNode(path.join(home, ".volta", "bin", "volta-shim"), "0.0.0", "0")
  symlinkSync(voltaShim, path.join(home, ".volta", "bin", "node"))
  fakeNode(path.join(home, ".asdf", "shims", "node"), "22.18.0", "127")
  fakeNode(path.join(home, ".local", "share", "mise", "shims", "node"), "22.18.0", "127")
  mkdirSync(path.join(shims, "linked"))
  symlinkSync(voltaShim, path.join(shims, "linked", "node"))
  const onPath = [path.join(home, ".volta", "bin"), path.join(home, ".asdf", "shims"), path.join(home, ".local", "share", "mise", "shims"), path.join(shims, "linked")]
  assert.deepEqual(bootstrap.candidatePaths({ env: { PATH: onPath.join(":") }, platform: "darwin", homeDir: path.join(shims, "nobody"), systemPrefix: path.join(shims, "none") }), [])
})

test("the Claude inline launcher answers the handshake when bootstrap.cjs itself cannot load", async () => {
  const claude = JSON.parse(readFileSync(path.join(pluginRoot, ".mcp.claude-codex.json"), "utf8")).mcpServers.desk
  const plugin = await mkTempRoot("desk-bootstrap-broken-plugin-")
  mkdirSync(path.join(plugin, "mcp"))
  writeFileSync(path.join(plugin, "mcp", "bootstrap.cjs"), "module.exports = {\n  run: function (\n")
  const result = spawnSync(process.execPath, claude.args, {
    cwd: plugin,
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", DESK_PLUGIN_ROOT: plugin, NODE_OPTIONS: "" },
    input: [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "desk_status" } },
    ].map((message) => JSON.stringify(message)).join("\n") + "\n",
  })
  assert.equal(result.status, 0, result.stderr)
  const [list, status] = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line))
  assert.deepEqual(list.result.tools.map((tool) => tool.name), SERVED_NAMES)
  const payload = JSON.parse(status.result.content[0].text)
  assert.equal(payload.state, "degraded:bootstrap_failed")
  assert.match(result.stderr, /\[desk-mcp\] launcher: /u)
})

test("the Claude inline launcher answers the handshake when bootstrap.cjs run() rejects", async () => {
  const claude = JSON.parse(readFileSync(path.join(pluginRoot, ".mcp.claude-codex.json"), "utf8")).mcpServers.desk
  const plugin = await mkTempRoot("desk-bootstrap-rejecting-plugin-")
  mkdirSync(path.join(plugin, "mcp"))
  writeFileSync(path.join(plugin, "mcp", "bootstrap.cjs"), "module.exports = { run: function () { return Promise.reject(new Error('run rejected late')) } }\n")
  const result = spawnSync(process.execPath, claude.args, {
    cwd: plugin,
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", DESK_PLUGIN_ROOT: plugin, NODE_OPTIONS: "" },
    input: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "desk_status" } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "task_create" } },
    ].map((message) => JSON.stringify(message)).join("\n") + "\n",
  })
  assert.equal(result.status, 0, result.stderr)
  const [init, list, status, gated] = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line))
  assert.equal(init.result.serverInfo.name, "desk-mcp-launcher")
  assert.deepEqual(list.result.tools.map((tool) => tool.name), SERVED_NAMES)
  const payload = JSON.parse(status.result.content[0].text)
  assert.equal(payload.state, "degraded:bootstrap_failed")
  assert.match(payload.fix, /run rejected late/u)
  assert.equal(status.result.isError, false)
  assert.equal(gated.result.isError, true)
  assert.match(result.stderr, /\[desk-mcp\] launcher: run rejected late/u)
})

test("on Windows with no Node anywhere, the degraded answer puts the fix first and says the registry PATH was searched", async () => {
  const root = await mkTempRoot("desk-bootstrap-windows-missing-")
  const input = new PassThrough()
  const output = new PassThrough()
  const read = collect(output)
  const running = bootstrap.run({ ...machine(root, { platform: "win32", arch: "x64" }), registryPath: () => [], args: [], stdin: input, stdout: output, stderr: { write() {} } })
  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "desk_status", arguments: {} } })}\n`)
  await running
  const payload = toolPayload(read()[0])
  assert.deepEqual(Object.keys(payload).slice(0, 5), ["status", "state", "code", "fix", "summary"])
  assert.match(payload.fix, /^Run `winget install /u)
  assert.match(payload.summary, /under the usual version managers or on the Windows registry's PATH, so/u)
})

test("with no pack for this platform the node_missing fix still names a command", async () => {
  const root = await mkTempRoot("desk-bootstrap-nopack-")
  const input = new PassThrough()
  const output = new PassThrough()
  const read = collect(output)
  const running = bootstrap.run({ ...machine(root, { platform: "sunos", arch: "sparc" }), args: [], stdin: input, stdout: output, stderr: { write() {} } })
  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "desk_status", arguments: { detail: true } } })}\n`)
  await running
  const payload = toolPayload(read()[0])
  assert.equal(payload.recommended_node_major, null)
  assert.doesNotMatch(payload.summary, /ideally/u)
  assert.match(payload.fix, /nvm install --lts|brew install node`/u)
})
