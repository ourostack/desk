import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, describe, it } from "node:test";
import { removeTreeSync } from "../_remove_tree.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mcpRoot = path.resolve(__dirname, "../../../../../plugins/desk/mcp");
const deskPluginRoot = path.resolve(mcpRoot, "..");
const fixtureRoot = path.join(mcpRoot, "../../../tests/desk/mcp/__tests__/fixtures/runtime");
const runtimeArtifactNames = new Set([
  ".desk-runtime-cache.json",
  "node_modules",
  "package-lock.json",
  "package.json",
  "runtime-cache",
  "source-mirror",
]);

const bootstrapModule = await import("../../../../../plugins/desk/mcp/src/runtime/bootstrap.js");
const runtimeDepsModule = await import("../../../../../plugins/desk/mcp/src/runtime/runtime-deps.js");
const {
  buildRuntimeDependencyPack,
  buildRuntimeSupportMatrix,
  deriveRuntimeSupportMatrixPath,
} = runtimeDepsModule;
const { prepareRuntime } = bootstrapModule;
const packageJson = readJson(path.join(mcpRoot, "package.json"));
const packageLock = readJson(path.join(mcpRoot, "package-lock.json"));

const tempRoots = [];

afterEach(() => {
  for (const tempRoot of tempRoots.splice(0)) {
    removeTreeSync(tempRoot);
  }
});

function makeTempRoot(prefix) {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(tempRoot);
  return tempRoot;
}

function makeUntrackedTempRoot(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function ensureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

function makeInstalledPluginFixture(tempRoot) {
  const pluginRoot = path.join(tempRoot, "installed", "desk");
  cpSync(deskPluginRoot, pluginRoot, {
    recursive: true,
    filter: (sourcePath) => {
      const relativePath = path.relative(deskPluginRoot, sourcePath);
      return relativePath === "" || (relativePath !== "mcp/node_modules" && !relativePath.startsWith(`mcp/node_modules${path.sep}`));
    },
  });
  const runtimeMcpRoot = path.join(pluginRoot, "mcp");
  buildRuntimeDependencyPack({
    mcpRoot,
    outputRoot: path.join(runtimeMcpRoot, "artifacts", "runtime-deps"),
    platform: process.platform,
    arch: process.arch,
    nodeAbi: process.versions.modules,
    createdAt: "1970-01-01T00:00:00.000Z",
    provenanceSource: "cache_and_launch.test installed plugin fixture",
  });
  const runtimePackageJson = readJson(path.join(runtimeMcpRoot, "package.json"));
  writeJson(
    deriveRuntimeSupportMatrixPath({
      mcpRoot: runtimeMcpRoot,
      packageJson: runtimePackageJson,
    }),
    buildRuntimeSupportMatrix({
      mcpRoot: runtimeMcpRoot,
      packageJson: runtimePackageJson,
    }),
  );
  return { pluginRoot, mcpRoot: runtimeMcpRoot };
}

// Building an installed plugin copies the plugin and builds its runtime dependency pack, about 30 s a time on Windows. The tests
// that only read the installed plugin share one, and each of them must leave it exactly as built; a test that changes what is
// installed beside it builds its own.
let sharedInstalledRoot = null;
let sharedInstalled = null;
let sharedInstalledState = null;
after(() => {
  if (sharedInstalledRoot !== null) removeTreeSync(sharedInstalledRoot);
});
function sharedInstalledPluginFixture(t) {
  if (sharedInstalled === null) {
    sharedInstalledRoot = makeUntrackedTempRoot("desk-installed-plugin-");
    sharedInstalled = makeInstalledPluginFixture(sharedInstalledRoot);
    sharedInstalledState = snapshotImmutableState(sharedInstalled);
  }
  t.after(() => assertImmutableStateUnchanged(sharedInstalledState));
  return sharedInstalled;
}

function hasRuntimeDeps(cacheDir) {
  return (
    existsSync(path.join(cacheDir, "node_modules")) &&
    existsSync(path.join(cacheDir, "package.json")) &&
    existsSync(path.join(cacheDir, "package-lock.json"))
  );
}

function assertNoDeskStateRuntimeDeps(deskRoot) {
  assert.deepEqual(
    findRuntimeArtifactsUnder(path.join(deskRoot, ".state")),
    [],
    "runtime dependency artifacts must not be written anywhere under desk .state",
  );
}

function findRuntimeArtifactsUnder(rootPath) {
  if (!existsSync(rootPath)) return [];
  const matches = [];
  const walk = (current, relativePrefix = "") => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relativePath = path.join(relativePrefix, entry.name);
      const absolutePath = path.join(current, entry.name);
      if (runtimeArtifactNames.has(entry.name)) {
        matches.push(relativePath);
        if (entry.isDirectory()) continue;
      }
      if (entry.isDirectory()) walk(absolutePath, relativePath);
    }
  };
  walk(rootPath);
  return matches.sort();
}

function assertNoRuntimeArtifactsUnder(rootPath, message) {
  assert.deepEqual(findRuntimeArtifactsUnder(rootPath), [], message);
}

function listTree(dirPath, { skipPaths = [] } = {}) {
  if (!existsSync(dirPath)) return [];
  const entries = [];
  const walk = (current, relativePrefix = "") => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relativePath = path.join(relativePrefix, entry.name);
      const absolutePath = path.join(current, entry.name);
      if (skipPaths.some((skipPath) => absolutePath === skipPath || absolutePath.startsWith(`${skipPath}${path.sep}`))) {
        continue;
      }
      const stat = statSync(absolutePath);
      entries.push({
        path: relativePath,
        type: entry.isDirectory() ? "dir" : "file",
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
      if (entry.isDirectory()) walk(absolutePath, relativePath);
    }
  };
  walk(dirPath);
  return entries;
}

function snapshotPath(targetPath) {
  if (!existsSync(targetPath)) return { exists: false };
  const stat = statSync(targetPath);
  if (!stat.isDirectory()) {
    return {
      exists: true,
      type: "file",
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }
  return {
    exists: true,
    type: "dir",
    entries: listTree(targetPath),
  };
}

function forbiddenPluginArtifactPathsFor({ pluginRoot, mcpRoot }) {
  return [
    path.join(pluginRoot, ".desk-runtime-cache.json"),
    path.join(pluginRoot, ".state"),
    path.join(pluginRoot, "node_modules"),
    path.join(pluginRoot, "runtime-cache"),
    path.join(pluginRoot, "source-mirror"),
    path.join(mcpRoot, ".desk-runtime-cache.json"),
    path.join(mcpRoot, ".state"),
    path.join(mcpRoot, "node_modules"),
    path.join(mcpRoot, "runtime-cache"),
    path.join(mcpRoot, "source-mirror"),
  ];
}

function snapshotImmutableState({ pluginRoot, mcpRoot }) {
  return {
    pluginRoot,
    pluginArtifacts: new Map(forbiddenPluginArtifactPathsFor({ pluginRoot, mcpRoot }).map((targetPath) => [targetPath, snapshotPath(targetPath)])),
    pluginSourceTree: listTree(pluginRoot),
  };
}

function assertImmutableStateUnchanged(before) {
  assert.deepEqual(
    listTree(before.pluginRoot),
    before.pluginSourceTree,
    `${before.pluginRoot} plugin source must not be mutated by runtime startup`,
  );
  for (const [targetPath, expected] of before.pluginArtifacts.entries()) {
    assert.deepEqual(snapshotPath(targetPath), expected, `${targetPath} must not be created or mutated by runtime startup`);
  }
}

function mcpServerFromConfig(configPath) {
  const config = readJson(configPath);
  assert.ok(config.mcpServers?.desk, `${configPath} should declare a desk MCP server`);
  return config.mcpServers.desk;
}

function mcpServerFromManifest(manifestPath, { pluginRoot = deskPluginRoot } = {}) {
  const manifest = readJson(manifestPath);
  if (typeof manifest.mcpServers === "string") {
    const configPath = path.resolve(pluginRoot, manifest.mcpServers);
    assert.equal(existsSync(configPath), true, `${manifestPath} mcpServers must resolve relative to the installed plugin root: ${configPath}`);
    return mcpServerFromConfig(configPath);
  }
  assert.ok(manifest.mcpServers?.desk, `${manifestPath} should declare or reference a desk MCP server`);
  return manifest.mcpServers.desk;
}

function manifestCases(pluginRoot = deskPluginRoot) {
  return [
    {
      id: "desk plugin.json",
      sourcePath: path.join(pluginRoot, "plugin.json"),
    },
    {
      id: "claude plugin.json",
      sourcePath: path.join(pluginRoot, ".claude-plugin/plugin.json"),
    },
  ];
}

function declarationCases(pluginRoot = deskPluginRoot) {
  return [
    {
      id: "explicit shared .mcp.claude-codex.json",
      sourcePath: path.join(pluginRoot, ".mcp.claude-codex.json"),
      configBaseDir: pluginRoot,
      expandTokens: ["CLAUDE_PLUGIN_ROOT", "PLUGIN_ROOT"],
      resolveRelativeCwdFromConfig: false,
      resolveServer: () => mcpServerFromConfig(path.join(pluginRoot, ".mcp.claude-codex.json")),
    },
    {
      id: "desk plugin.json",
      sourcePath: path.join(pluginRoot, "plugin.json"),
      configBaseDir: pluginRoot,
      expandTokens: ["COPILOT_PLUGIN_ROOT"],
      resolveRelativeCwdFromConfig: false,
      resolveServer: () => mcpServerFromManifest(path.join(pluginRoot, "plugin.json"), { pluginRoot }),
    },
    {
      id: "claude plugin.json",
      sourcePath: path.join(pluginRoot, ".claude-plugin/plugin.json"),
      configBaseDir: pluginRoot,
      expandTokens: ["CLAUDE_PLUGIN_ROOT"],
      resolveRelativeCwdFromConfig: false,
      resolveServer: () => mcpServerFromManifest(path.join(pluginRoot, ".claude-plugin/plugin.json"), { pluginRoot }),
    },
    {
      id: "generic stdio fixture",
      sourcePath: path.join(fixtureRoot, "host-launch/generic-stdio.mcp.json"),
      // The fixture models a config four folders below the plugin's mcp/ folder; its cwd, "../../../..", resolves from there.
      configBaseDir: path.join(pluginRoot, "mcp/__tests__/fixtures/runtime/host-launch"),
      expandTokens: [],
      resolveRelativeCwdFromConfig: true,
      resolveServer: () => mcpServerFromConfig(path.join(fixtureRoot, "host-launch/generic-stdio.mcp.json")),
    },
  ];
}

function staticLaunchConfigCases() {
  return declarationCases();
}

function rawEntrypointConfigCases(pluginRoot = deskPluginRoot) {
  return [
    {
      id: "desk .mcp.claude-codex.json",
      sourcePath: path.join(pluginRoot, ".mcp.claude-codex.json"),
      expectedCommand: "node",
      // An inline ES5 launcher: find the plugin through DESK_PLUGIN_ROOT or the working directory, then run the cross-platform bootstrap.
      expectedArgs: (args) => {
        assert.equal(args.length, 2);
        assert.equal(args[0], "-e");
        assert.ok(args[1].startsWith("var fs=require('fs'),path=require('path'),roots=[process.env.DESK_PLUGIN_ROOT,process.cwd()],root=null,"));
        assert.match(args[1], /require\(path\.join\(root,'mcp','bootstrap\.cjs'\)\)\.run\(\)/u);
      },
      expectedCwd: ".",
      expectedEnv: {
        DESK_PLUGIN_ROOT: "${CLAUDE_PLUGIN_ROOT}",
      },
    },
    {
      id: "desk .mcp.copilot.json",
      sourcePath: path.join(pluginRoot, ".mcp.copilot.json"),
      expectedCommand: "node",
      expectedArgs: ["${COPILOT_PLUGIN_ROOT}/mcp/bootstrap.cjs"],
      expectedCwd: undefined,
      expectedEnv: {},
    },
  ];
}

function assertNoUnsupportedLaunchPlaceholders(id, value) {
  if (typeof value === "string") {
    assert.equal(value.includes("${pluginRoot}"), false, `${id} must not rely on undocumented \${pluginRoot} substitution`);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoUnsupportedLaunchPlaceholders(id, item);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) {
      assertNoUnsupportedLaunchPlaceholders(id, item);
    }
  }
}

function materializeHostLaunch(server, {
  configBaseDir,
  expandTokens,
  processCwd,
  resolveRelativeCwdFromConfig,
}) {
  assertNoUnsupportedLaunchPlaceholders("MCP launch config", server);
  const expandedCwd = expandSupportedHostTokens(server.cwd ?? ".", {
    pluginRoot: configBaseDir,
    expandTokens,
  });
  const cwd = path.isAbsolute(expandedCwd)
    ? expandedCwd
    : path.resolve(resolveRelativeCwdFromConfig ? configBaseDir : processCwd, expandedCwd);
  const commandValue = expandSupportedHostTokens(server.command, {
    pluginRoot: configBaseDir,
    expandTokens,
  });
  const command = pathLikeLaunchValue(commandValue)
    ? path.resolve(cwd, commandValue)
    : commandValue;
  const args = (server.args ?? []).map((arg) => {
    const value = expandSupportedHostTokens(arg, {
      pluginRoot: configBaseDir,
      expandTokens,
    });
    return pathLikeLaunchValue(value) ? path.resolve(cwd, value) : value;
  });
  const env = Object.fromEntries(
    Object.entries(server.env ?? {}).map(([name, value]) => [
      name,
      expandSupportedHostTokens(value, {
        pluginRoot: configBaseDir,
        expandTokens,
      }),
    ]),
  );
  return {
    command,
    args,
    cwd,
    env,
  };
}

function expandSupportedHostTokens(value, { pluginRoot, expandTokens }) {
  if (typeof value !== "string") return value;
  return expandTokens.reduce(
    (expanded, token) => expanded.replaceAll(`\${${token}}`, pluginRoot),
    value,
  );
}

function pathLikeLaunchValue(value) {
  return typeof value === "string"
    && (value.startsWith("./") || value.startsWith("../") || path.isAbsolute(value));
}

function assertPluginScopedLaunchArgs(id, declaration) {
  const server = declaration.resolveServer();
  assert.equal(server.command, "node", `${id} must launch through the host-provided node command`);
  assertNoUnsupportedLaunchPlaceholders(id, server);
  const launch = materializeHostLaunch(server, {
    ...declaration,
    processCwd: makeTempRoot("desk-host-contract-cwd-"),
  });
  // Desk plugin declarations start the cross-platform bootstrap, which picks a compatible Node itself; a generic stdio consumer names index.js directly.
  const entrypointArg = launch.args.find((arg) => /\/mcp\/(?:bootstrap\.cjs|index\.js)$/u.test(arg.replaceAll("\\", "/")));
  if (entrypointArg) {
    assert.equal(path.isAbsolute(entrypointArg), true, `${id} MCP entrypoint arg must materialize to an absolute installed path`);
    assert.equal(existsSync(entrypointArg), true, `${id} materialized MCP entrypoint must exist`);
    return;
  }
  assert.equal(launch.args[0], "-e", `${id} must use the shared Node bootstrap when it has no direct entrypoint arg`);
  assert.match(launch.args[1], /DESK_PLUGIN_ROOT/u, `${id} shared bootstrap must resolve the installed Desk root`);
  assert.match(launch.args[1], /'mcp','bootstrap\.cjs'/u, `${id} shared bootstrap must run mcp/bootstrap.cjs`);
  const envRoot = launch.env.DESK_PLUGIN_ROOT;
  assert.equal(
    envRoot === declaration.configBaseDir || launch.cwd === declaration.configBaseDir,
    true,
    `${id} must provide the installed plugin root through the environment or resolved cwd`,
  );
}

function makeMcpEnvelope(id, method, params = {}) {
  return `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
}

function waitForResponse(child, id, stderrChunks, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let stdoutBuffer = "";
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for response ${id}. stderr:\n${stderrChunks.join("")}`));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timeout);
      child.stdout.off("data", onStdout);
      child.off("exit", onExit);
      child.off("error", onError);
    };

    const onError = (error) => {
      cleanup();
      reject(error);
    };

    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`MCP process exited before response ${id} (code=${code}, signal=${signal}). stderr:\n${stderrChunks.join("")}`));
    };

    const onStdout = (chunk) => {
      stdoutBuffer += chunk.toString("utf8");
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === id) {
          cleanup();
          resolve(message);
          return;
        }
      }
    };

    child.stdout.on("data", onStdout);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function runListToolsSession({ command, args, cwd, env, waitForAdmission = false }) {
  const stderrChunks = [];
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));
  const closePromise = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));

  try {
    child.stdin.write(makeMcpEnvelope(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "cache-and-launch-test", version: "1.0.0" },
    }));
    const init = await waitForResponse(child, 1, stderrChunks);
    assert.equal(init.error, undefined, `initialize failed: ${JSON.stringify(init.error)}`);

    child.stdin.write(makeMcpEnvelope(2, "tools/list"));
    const tools = await waitForResponse(child, 2, stderrChunks);
    assert.equal(tools.error, undefined, `tools/list failed: ${JSON.stringify(tools.error)}`);
    assert.ok(Array.isArray(tools.result?.tools), "tools/list should return tools");
    assert.ok(tools.result.tools.some((tool) => tool.name === "task_create"), "desk task_create tool should be available");
    // The handshake comes first; the runtime restore runs during admission afterwards. desk_status waits for it.
    for (let id = 3; waitForAdmission; id += 1) {
      child.stdin.write(makeMcpEnvelope(id, "tools/call", { name: "desk_status", arguments: { detail: true } }));
      const status = JSON.parse((await waitForResponse(child, id, stderrChunks)).result.content[0].text);
      if (status.state !== "admitting") break;
    }
    return tools;
  } finally {
    // The bootstrap can answer from its catalog while it is still starting its server.
    // Closing stdin cancels that launch or lets the launcher await its server's shutdown.
    let deadline;
    try {
      child.stdin.end();
      const { code, signal } = await Promise.race([
        closePromise,
        new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error(`MCP shutdown did not finish within 10 seconds. stderr:\n${stderrChunks.join("")}`)), 10000);
        }),
      ]);
      assert.equal(signal, null, "MCP host shutdown must not require a signal");
      assert.equal(code, 0, `MCP host shutdown failed. stderr:\n${stderrChunks.join("")}`);
    } finally {
      clearTimeout(deadline);
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        if (process.platform === "win32") {
          const killed = spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { encoding: "utf8", timeout: 10000, windowsHide: true });
          assert.ifError(killed.error);
          assert.equal(killed.status, 0, `Could not end the owned MCP fixture: ${killed.stderr}`);
        } else child.kill("SIGKILL");
        await closePromise;
      }
    }
  }
}

async function runIndexListTools({ runtimeMcpRoot = mcpRoot, args, cwd, env }) {
  return runListToolsSession({
    command: process.execPath,
    args: [path.join(runtimeMcpRoot, "index.js"), ...args],
    cwd,
    env,
    waitForAdmission: true,
  });
}

function makeDeskHome(tempRoot) {
  const homeDir = ensureDir(path.join(tempRoot, "home"));
  const deskRoot = ensureDir(path.join(homeDir, "ms-desk"));
  return { homeDir, deskRoot };
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function prependNodeShimToPath(tempRoot, existingPath) {
  const binDir = ensureDir(path.join(tempRoot, "bin"));
  const invocationLogPath = path.join(tempRoot, "node-shim-invocations.log");
  if (process.platform === "win32") {
    // Windows starts `node` only from a node.exe on PATH; a node.cmd shim is never found by a spawn without a shell. So the PATH holds this Node's own folder and the system folder, and nothing logs the launch.
    return {
      invocationLogPath,
      path: [path.dirname(process.execPath), process.env.SystemRoot && path.join(process.env.SystemRoot, "System32")].filter(Boolean).join(path.delimiter),
    };
  } else {
    const shimPath = path.join(binDir, "node");
    writeFileSync(shimPath, `#!/bin/sh\nprintf '%s\\n' "node $*" >> ${shellQuote(invocationLogPath)}\nexec ${shellQuote(process.execPath)} "$@"\n`);
    chmodSync(shimPath, 0o755);
  }
  return {
    invocationLogPath,
    path: [binDir, existingPath ?? ""].filter(Boolean).join(path.delimiter),
  };
}

describe("runtime cache and host launch contract", () => {
  it("closes a host's stdin and waits for its directory-holding worker before fixture removal", async () => {
    for (let repeat = 0; repeat < 5; repeat += 1) {
      const tempRoot = makeTempRoot("desk-host-shutdown-");
      const workerRoot = ensureDir(path.join(tempRoot, "worker"));
      const receipt = path.join(tempRoot, "closed.json");
      const pluginRoot = ensureDir(path.join(tempRoot, "plugin"));
      cpSync(path.join(deskPluginRoot, ".mcp.claude-codex.json"), path.join(pluginRoot, ".mcp.claude-codex.json"));
      writeFileSync(path.join(ensureDir(path.join(pluginRoot, "mcp")), "bootstrap.cjs"), `
        exports.run = () => {
          const { spawn } = require("node:child_process");
          const fs = require("node:fs");
          const readline = require("node:readline");
          const worker = spawn(process.execPath, ["-e", "process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => process.exit(0), 1500)); process.stdout.write('ready');"], {
            cwd: ${JSON.stringify(workerRoot)}, stdio: ["pipe", "pipe", "ignore"]
          });
          // On Windows a new process opens its working directory while it starts, after spawn has returned.
          const ready = new Promise((resolve) => worker.stdout.once("data", resolve));
          worker.stdout.resume();
          const input = readline.createInterface({ input: process.stdin });
          input.on("line", async (line) => {
            const request = JSON.parse(line);
            await ready;
            let held = false;
            if (request.method === "tools/list" && process.platform === "win32") {
              try { fs.rmdirSync(${JSON.stringify(workerRoot)}); }
              catch (error) {
                if (!["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
                held = true;
              }
              if (!held) throw new Error("The control must hold the worker directory open");
            }
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "task_create" }] } }) + "\\n");
          });
          input.on("close", () => {
            worker.once("close", (code, signal) => {
              fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ code, signal }));
              process.exit(code === 0 && signal === null ? 0 : 1);
            });
            worker.stdin.end();
          });
        };
      `);
      const declaration = declarationCases(pluginRoot)[0];
      const launch = materializeHostLaunch(declaration.resolveServer(), { ...declaration, processCwd: tempRoot });
      await runListToolsSession({
        ...launch,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          ...launch.env,
        },
      });
      assert.deepEqual(readJson(receipt), { code: 0, signal: null }, "the worker must finish before the host returns");
      removeTreeSync(tempRoot);
      assert.equal(existsSync(tempRoot), false, "the entire fixture must be removable after shutdown");
    }
  });

  it("reports a host that answers the handshake but fails while closing", async () => {
    const tempRoot = makeTempRoot("desk-host-shutdown-failed-");
    await assert.rejects(runListToolsSession({
      command: process.execPath,
      args: ["-e", `
        const input = require("node:readline").createInterface({ input: process.stdin });
        input.on("line", (line) => {
          const request = JSON.parse(line);
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "task_create" }] } }) + "\\n");
        });
        input.on("close", () => process.exit(7));
      `],
      cwd: tempRoot,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    }), /MCP host shutdown failed/u);
    removeTreeSync(tempRoot);
    assert.equal(existsSync(tempRoot), false);
  });

  it("resolves committed host manifest MCP references relative to the installed plugin root", async (t) => {
    for (const manifest of manifestCases()) {
      await t.test(manifest.id, () => {
        const server = mcpServerFromManifest(manifest.sourcePath);
        assert.equal(server.type, "stdio", `${manifest.id} should resolve a stdio MCP server`);
        assert.ok(Array.isArray(server.args), `${manifest.id} should resolve launch args`);
      });
    }
  });

  it("committed MCP launch configs use plugin-scoped or explicitly cwd-scoped entrypoint args", async (t) => {
    for (const declaration of staticLaunchConfigCases()) {
      await t.test(declaration.id, () => {
        assertPluginScopedLaunchArgs(declaration.id, declaration);
      });
    }
  });

  it("committed Desk MCP config files keep distinct raw host entrypoint contracts", async (t) => {
    for (const declaration of rawEntrypointConfigCases()) {
      await t.test(declaration.id, () => {
        const server = mcpServerFromConfig(declaration.sourcePath);
        assert.equal(server.command, declaration.expectedCommand);
        if (typeof declaration.expectedArgs === "function") declaration.expectedArgs(server.args);
        else assert.deepEqual(server.args, declaration.expectedArgs);
        assert.equal(server.cwd, declaration.expectedCwd);
        assert.deepEqual(server.env ?? {}, declaration.expectedEnv);
      });
    }
  });

  it("uses activation-config runtimeCacheDir before DESK_RUNTIME_CACHE_DIR and never writes runtime deps under desk .state", async (t) => {
    const tempRoot = makeTempRoot("desk-runtime-cache-config-");
    const installed = sharedInstalledPluginFixture(t);
    const { homeDir, deskRoot } = makeDeskHome(tempRoot);
    const activationCache = ensureDir(path.join(tempRoot, "activation-cache"));
    const envCache = ensureDir(path.join(tempRoot, "env-cache"));
    const xdgCache = ensureDir(path.join(tempRoot, "xdg-cache"));
    const activationConfigPath = path.join(tempRoot, "activation.json");
    writeJson(activationConfigPath, {
      schema_version: 1,
      desk: { root: deskRoot },
      runtimeCacheDir: activationCache,
    });

    await runIndexListTools({
      runtimeMcpRoot: installed.mcpRoot,
      args: ["--activation-config", activationConfigPath],
      cwd: makeTempRoot("desk-runtime-cache-cwd-"),
      env: {
        ...process.env,
        DESK: "",
        DESK_RUNTIME_CACHE_DIR: envCache,
        XDG_CACHE_HOME: xdgCache,
        HOME: homeDir,
      },
    });

    assert.equal(hasRuntimeDeps(activationCache), true, "activation config runtimeCacheDir should receive runtime dependencies");
    assertNoRuntimeArtifactsUnder(envCache, "DESK_RUNTIME_CACHE_DIR should not be used when activation config supplies runtimeCacheDir");
    assertNoRuntimeArtifactsUnder(path.join(xdgCache, "ouroboros-skills", "desk"), "XDG cache fallback should not be used");
    assertNoDeskStateRuntimeDeps(deskRoot);
  });

  it("launches every committed host declaration from a temporary cwd without mutating plugin source/cache directories", async (t) => {
    const installed = sharedInstalledPluginFixture(t);
    {
      const before = snapshotImmutableState(installed);

      for (const declaration of declarationCases(installed.pluginRoot)) {
        await t.test(declaration.id, async () => {
          const tempRoot = makeTempRoot("desk-host-launch-");
          const { homeDir } = makeDeskHome(tempRoot);
          const runtimeCacheDir = ensureDir(path.join(tempRoot, "runtime-cache"));
          const server = declaration.resolveServer();
          // Only the shim and the system tools: the selector must find the shim, not whichever Node this machine has.
          const nodeShim = prependNodeShimToPath(tempRoot, "/usr/bin:/bin");
          const launch = materializeHostLaunch(server, {
            ...declaration,
            processCwd: tempRoot,
          });

          await runListToolsSession({
            command: launch.command,
            args: launch.args,
            cwd: launch.cwd,
            env: {
              ...process.env,
              ...launch.env,
              DESK: "",
              DESK_RUNTIME_CACHE_DIR: runtimeCacheDir,
              HOME: homeDir,
              USERPROFILE: homeDir,
              PATH: nodeShim.path,
              DESK_NODE_SYSTEM_PREFIX: ensureDir(path.join(tempRoot, "no-system-node")),
              // Version-manager folders from this machine must not reach the selector either.
              NVM_DIR: undefined,
              FNM_DIR: undefined,
              VOLTA_HOME: undefined,
              ASDF_DATA_DIR: undefined,
              MISE_DATA_DIR: undefined,
              XDG_DATA_HOME: undefined,
            },
          });
          if (process.platform !== "win32") {
            assert.match(readFileSync(nodeShim.invocationLogPath, "utf8"), /^node .+/u, `${declaration.id} must launch through the controlled node PATH shim`);
          }
        });
      }

      assertImmutableStateUnchanged(before);
    }
  });

  it("repairs cached runtime dependencies when the cache marker and dependency artifacts are stale", async (t) => {
    const tempRoot = makeTempRoot("desk-runtime-cache-marker-");
    const installed = sharedInstalledPluginFixture(t);
    const runtimeCacheDir = ensureDir(path.join(tempRoot, "runtime-cache"));

    prepareRuntime({ mcpRoot: installed.mcpRoot, env: process.env, runtimeCacheDir });
    const markerPath = path.join(runtimeCacheDir, ".desk-runtime-cache.json");
    const marker = readJson(markerPath);
    marker.plugin.version = "0.0.0-incompatible";
    writeJson(markerPath, marker);
    const cachedPackageJsonPath = path.join(runtimeCacheDir, "package.json");
    const cachedPackageJson = readJson(cachedPackageJsonPath);
    cachedPackageJson.version = "0.0.0-incompatible";
    writeJson(cachedPackageJsonPath, cachedPackageJson);
    const staleRuntimeArtifactPath = path.join(runtimeCacheDir, "node_modules/.stale-runtime-artifact");
    writeFileSync(staleRuntimeArtifactPath, "stale runtime artifact\n");

    prepareRuntime({ mcpRoot: installed.mcpRoot, env: process.env, runtimeCacheDir });
    const repairedMarker = readJson(markerPath);
    const repairedPackageJson = readJson(cachedPackageJsonPath);

    assert.equal(repairedMarker.plugin.version, packageJson.version, "runtime cache marker should be repaired from the committed pack");
    assert.equal(repairedPackageJson.version, packageJson.version, "runtime cache package.json should be restored from the committed pack");
    assert.equal(existsSync(staleRuntimeArtifactPath), false, "stale runtime dependency artifacts should be removed during cache repair");
  });

  it("repairs cached runtime dependencies when a required runtime file is missing despite current metadata", async (t) => {
    const tempRoot = makeTempRoot("desk-runtime-cache-required-file-");
    const installed = sharedInstalledPluginFixture(t);
    const runtimeCacheDir = ensureDir(path.join(tempRoot, "runtime-cache"));

    prepareRuntime({ mcpRoot: installed.mcpRoot, env: process.env, runtimeCacheDir });
    const requiredRuntimeFile = path.join(
      runtimeCacheDir,
      "node_modules",
      "@modelcontextprotocol",
      "sdk",
      "dist",
      "esm",
      "server",
      "index.js",
    );
    assert.equal(existsSync(requiredRuntimeFile), true, "test setup should restore the MCP SDK runtime file");
    rmSync(requiredRuntimeFile, { force: true });

    prepareRuntime({ mcpRoot: installed.mcpRoot, env: process.env, runtimeCacheDir });

    assert.equal(existsSync(requiredRuntimeFile), true, "current-marked caches missing required runtime files should be repaired");
  });

  // Review M3-11 D1: Copilot starts the server from `.mcp.copilot.json`, whose `env` is empty, so nothing names Desk's
  // plugin root, and the installed server runs from a source mirror with no `hooks/` beside it. Launched exactly the way
  // Copilot's config launches it, with no plugin-root variable from anywhere, desk_status must still read the plugin set
  // installed beside Desk and route the desk to the overlay's store.
  it("under Copilot's own launch config, desk_status reads the plugins installed beside Desk", async () => {
    const installRoot = makeUntrackedTempRoot("desk-copilot-factory-");
    try {
      const installed = makeInstalledPluginFixture(installRoot);
      const store = "example-org/team-factory";
      writeJson(path.join(ensureDir(path.join(installRoot, "installed", "overlay")), "plugin.json"), { name: "overlay", version: "1.0.0", desk: { factory: { store } } });
      const tempRoot = makeTempRoot("desk-copilot-factory-run-");
      const { homeDir, deskRoot } = makeDeskHome(tempRoot);
      const nodeShim = prependNodeShimToPath(tempRoot, "/usr/bin:/bin");
      const copilot = declarationCases(installed.pluginRoot).find((declaration) => declaration.id === "desk plugin.json");
      const server = copilot.resolveServer();
      assert.deepEqual(server.env, {}, "Copilot's config passes no environment of its own");
      const launch = materializeHostLaunch(server, { ...copilot, processCwd: tempRoot });
      const env = {
        ...process.env,
        ...launch.env,
        DESK: deskRoot,
        DESK_RUNTIME_CACHE_DIR: ensureDir(path.join(tempRoot, "runtime-cache")),
        HOME: homeDir,
        USERPROFILE: homeDir,
        XDG_STATE_HOME: path.join(tempRoot, "state"),
        XDG_CACHE_HOME: path.join(tempRoot, "cache"),
        PATH: nodeShim.path,
        DESK_NODE_SYSTEM_PREFIX: ensureDir(path.join(tempRoot, "no-system-node")),
      };
      for (const name of ["DESK_PLUGIN_ROOT", "CLAUDE_PLUGIN_ROOT", "PLUGIN_ROOT", "COPILOT_PLUGIN_ROOT", "CLAUDE_CONFIG_DIR", "NVM_DIR", "FNM_DIR", "VOLTA_HOME", "ASDF_DATA_DIR", "MISE_DATA_DIR", "XDG_DATA_HOME"]) delete env[name];
      const status = await deskStatusSession({ command: launch.command, args: launch.args, cwd: launch.cwd, env });
      assert.deepEqual(
        { store: status.factory?.store, source: status.factory?.source, consent: status.factory?.consent },
        { store, source: "overlay", consent: "undecided" },
        `desk_status.factory under Copilot's launch: ${JSON.stringify(status.factory ?? status)}`,
      );
    } finally {
      removeTreeSync(installRoot);
    }
  });
});

async function deskStatusSession({ command, args, cwd, env }) {
  const stderrChunks = [];
  const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));
  const closePromise = new Promise((resolve) => child.once("close", resolve));
  try {
    child.stdin.write(makeMcpEnvelope(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "copilot-factory-test", version: "1.0.0" } }));
    await waitForResponse(child, 1, stderrChunks);
    let detailDeadline = null;
    for (let id = 2; ; id += 1) {
      child.stdin.write(makeMcpEnvelope(id, "tools/call", { name: "desk_status", arguments: { detail: true } }));
      const status = JSON.parse((await waitForResponse(child, id, stderrChunks, 60000)).result.content[0].text);
      if (status.state === "admitting") continue;
      // A ready answer can still be waiting for its detail, which a later call serves; `factory` is part of the detail.
      // Detail that has not arrived 30 s after admission is returned as it is, so the caller's assertion fails and shows it.
      detailDeadline ??= Date.now() + 30000;
      if (status.detail_pending !== true || Date.now() > detailDeadline) return status;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    child.kill("SIGTERM");
    await closePromise;
  }
}
