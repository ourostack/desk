#!/usr/bin/env node
"use strict";

// Projects each shipped plugin into an in-memory Agent Plugins 1.0.0 manifest (plugin.json plus mcp.json) and checks
// it against the 1.0.0 JSON Schema constraints. Desk's live manifests are read, never written: adopting the portable
// shape for real waits for Agent Plugins 1.1.0 (see scripts/check-agent-plugins-1-1.cjs).

const fs = require("node:fs");
const path = require("node:path");

const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const COPILOT_NAMESPACE = "com.github.copilot";
const PLUGINS = ["desk", "crew", "people-skills", "plain-language", "superpowers"];
const PORTABLE_KEYS = ["name", "version", "description", "author", "homepage", "repository", "license", "keywords"];
const PLUGIN_NAME_PATTERN = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const DOMAIN_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const REVERSE_DOMAIN_PATTERN = new RegExp(`^${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})+$`, "iu");
const CWD_PATTERN = /^(?:\.\/|\$\{PLUGIN_ROOT\}(?:\/|$)|\$\{PLUGIN_DATA\}(?:\/|$))/u;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function projectManifest(manifest, mcpServers) {
  const plugin = { $schema: PLUGIN_SCHEMA };
  const extension = {};
  for (const [key, value] of Object.entries(manifest)) {
    if (key === "$schema") continue;
    if (PORTABLE_KEYS.includes(key)) plugin[key] = value;
    else if (key !== "mcpServers") extension[key] = value;
  }
  if (Object.keys(extension).length > 0) plugin.extensions = { [COPILOT_NAMESPACE]: extension };
  let mcp = null;
  if (mcpServers) {
    const servers = {};
    for (const [id, server] of Object.entries(mcpServers)) {
      servers[id] = {
        ...server,
        ...(Array.isArray(server.args) ? { args: server.args.map((arg) => String(arg).split("${COPILOT_PLUGIN_ROOT}").join("${PLUGIN_ROOT}")) } : {}),
        ...(server.type === "stdio" || server.command ? { cwd: "./" } : {}),
      };
    }
    mcp = { $schema: MCP_SCHEMA, mcpServers: servers };
  }
  return { plugin, mcp };
}

function validatePluginJson(plugin) {
  const errors = [];
  if (!isObject(plugin)) return ["plugin.json must be an object"];
  const allowed = new Set(["$schema", ...PORTABLE_KEYS, "extensions"]);
  for (const key of Object.keys(plugin)) if (!allowed.has(key)) errors.push(`plugin.json: unexpected top-level key "${key}"`);
  if (plugin.$schema !== PLUGIN_SCHEMA) errors.push(`plugin.json: $schema must be ${PLUGIN_SCHEMA}`);
  if (typeof plugin.name !== "string" || plugin.name.length < 1 || plugin.name.length > 64 || !PLUGIN_NAME_PATTERN.test(plugin.name)) {
    errors.push("plugin.json: name must be 1-64 lowercase letters, digits, '.' or '-', without '--' or '..'");
  }
  for (const key of ["version", "description", "homepage", "repository", "license"]) {
    if (key in plugin && typeof plugin[key] !== "string") errors.push(`plugin.json: ${key} must be a string`);
  }
  if ("author" in plugin) {
    if (!isObject(plugin.author)) errors.push("plugin.json: author must be an object");
    else {
      for (const [key, value] of Object.entries(plugin.author)) {
        if (!["name", "email", "url"].includes(key)) errors.push(`plugin.json: author.${key} is not allowed`);
        else if (typeof value !== "string") errors.push(`plugin.json: author.${key} must be a string`);
      }
    }
  }
  if ("keywords" in plugin && !(Array.isArray(plugin.keywords) && plugin.keywords.every((item) => typeof item === "string"))) {
    errors.push("plugin.json: keywords must be an array of strings");
  }
  if ("extensions" in plugin) {
    if (!isObject(plugin.extensions)) errors.push("plugin.json: extensions must be an object");
    else for (const [key, value] of Object.entries(plugin.extensions)) {
      if (!REVERSE_DOMAIN_PATTERN.test(key)) errors.push(`plugin.json: extensions["${key}"] must use a reverse-domain namespace`);
      if (!isObject(value)) errors.push(`plugin.json: extensions["${key}"] must be an object`);
    }
  }
  return errors;
}

function validateServer(id, server) {
  const errors = [];
  const at = `mcp.json: mcpServers.${id}`;
  if (!isObject(server)) return [`${at} must be an object`];
  const allowedByType = { stdio: ["type", "command", "args", "env", "cwd"], "streamable-http": ["type", "url", "headers"], sse: ["type", "url", "headers"] };
  const allowed = allowedByType[server.type];
  if (!allowed) return [`${at}.type must be stdio, streamable-http or sse`];
  for (const key of Object.keys(server)) if (!allowed.includes(key)) errors.push(`${at}: unexpected key "${key}" for type ${server.type}`);
  if (server.type === "stdio") {
    if (typeof server.command !== "string" || server.command === "") errors.push(`${at}.command must be a non-empty string`);
    if ("args" in server && !(Array.isArray(server.args) && server.args.every((item) => typeof item === "string"))) errors.push(`${at}.args must be an array of strings`);
    for (const arg of Array.isArray(server.args) ? server.args : []) {
      if (typeof arg === "string" && arg.includes("${COPILOT_PLUGIN_ROOT}")) errors.push(`${at}.args still uses \${COPILOT_PLUGIN_ROOT}; use \${PLUGIN_ROOT}`);
    }
    if ("env" in server) {
      if (!isObject(server.env)) errors.push(`${at}.env must be an object`);
      else for (const [key, value] of Object.entries(server.env)) {
        if (key === "PLUGIN_ROOT" || key === "PLUGIN_DATA") errors.push(`${at}.env must not set ${key}`);
        if (typeof value !== "string") errors.push(`${at}.env.${key} must be a string`);
      }
    }
    if ("cwd" in server && (typeof server.cwd !== "string" || !CWD_PATTERN.test(server.cwd))) {
      errors.push(`${at}.cwd must start with ./, \${PLUGIN_ROOT} or \${PLUGIN_DATA}`);
    }
  } else {
    if (typeof server.url !== "string" || server.url === "") errors.push(`${at}.url must be a non-empty string`);
    if ("headers" in server && !(isObject(server.headers) && Object.values(server.headers).every((item) => typeof item === "string"))) {
      errors.push(`${at}.headers must be an object of strings`);
    }
  }
  return errors;
}

function validateMcpJson(mcp) {
  if (!isObject(mcp)) return ["mcp.json must be an object"];
  const errors = [];
  for (const key of Object.keys(mcp)) if (!["$schema", "mcpServers"].includes(key)) errors.push(`mcp.json: unexpected top-level key "${key}"`);
  if (mcp.$schema !== MCP_SCHEMA) errors.push(`mcp.json: $schema must be ${MCP_SCHEMA}`);
  if (!isObject(mcp.mcpServers)) errors.push("mcp.json: mcpServers must be an object");
  else for (const [id, server] of Object.entries(mcp.mcpServers)) errors.push(...validateServer(id, server));
  return errors;
}

function checkPlugin(name, { repoRoot = path.resolve(__dirname, "..") } = {}) {
  const dir = path.join(repoRoot, "plugins", name);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "plugin.json"), "utf8"));
  let servers = null;
  if (typeof manifest.mcpServers === "string") {
    servers = JSON.parse(fs.readFileSync(path.join(dir, manifest.mcpServers), "utf8")).mcpServers;
  } else if (isObject(manifest.mcpServers)) {
    servers = manifest.mcpServers;
  }
  const { plugin, mcp } = projectManifest(manifest, servers);
  const errors = validatePluginJson(plugin);
  if (mcp) errors.push(...validateMcpJson(mcp));
  if (!fs.existsSync(path.join(dir, "skills"))) errors.push("skills/ directory is missing");
  return { plugin, mcp, errors: errors.map((message) => `${name}: ${message}`) };
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function checkPortableArtifacts(name, { repoRoot = path.resolve(__dirname, "..") } = {}) {
  const dir = path.join(repoRoot, "plugins", name);
  const vendorDir = path.join(dir, COPILOT_NAMESPACE);
  const pluginFile = path.join(vendorDir, "plugin.portable.json");
  const mcpFile = path.join(vendorDir, "mcp.portable.json");
  if (!fs.existsSync(vendorDir)) {
    return name === "desk" ? [`${name}: ${COPILOT_NAMESPACE}/ vendor directory is missing`] : [];
  }
  const errors = [];
  if (fs.existsSync(path.join(vendorDir, "extensions"))) {
    errors.push(`${name}: ${COPILOT_NAMESPACE}/extensions/ must not exist (triggers interactive approval prompts in Copilot app)`);
  }
  const { plugin: projectedPlugin, mcp: projectedMcp } = checkPlugin(name, { repoRoot });
  if (!fs.existsSync(pluginFile)) {
    errors.push(`${name}: ${COPILOT_NAMESPACE}/plugin.portable.json is missing`);
  } else {
    const portablePlugin = JSON.parse(fs.readFileSync(pluginFile, "utf8"));
    for (const message of validatePluginJson(portablePlugin)) errors.push(`${name}: ${COPILOT_NAMESPACE}/plugin.portable.json: ${message}`);
    for (const key of PORTABLE_KEYS) {
      if (!sameJson(portablePlugin[key], projectedPlugin[key])) {
        errors.push(`${name}: ${COPILOT_NAMESPACE}/plugin.portable.json: "${key}" drifted from plugin.json`);
      }
    }
    const copilotExt = portablePlugin.extensions?.[COPILOT_NAMESPACE];
    if (!isObject(copilotExt)) {
      errors.push(`${name}: ${COPILOT_NAMESPACE}/plugin.portable.json must declare extensions["${COPILOT_NAMESPACE}"]`);
    } else {
      for (const [key, target] of Object.entries(copilotExt)) {
        if (typeof target === "string" && target.startsWith("./") && !fs.existsSync(path.join(dir, target))) {
          errors.push(`${name}: ${COPILOT_NAMESPACE}/plugin.portable.json: extensions["${COPILOT_NAMESPACE}"].${key} target "${target}" does not exist`);
        }
      }
    }
  }
  if (projectedMcp !== null) {
    if (!fs.existsSync(mcpFile)) {
      errors.push(`${name}: ${COPILOT_NAMESPACE}/mcp.portable.json is missing`);
    } else {
      const portableMcp = JSON.parse(fs.readFileSync(mcpFile, "utf8"));
      for (const message of validateMcpJson(portableMcp)) errors.push(`${name}: ${COPILOT_NAMESPACE}/mcp.portable.json: ${message}`);
      if (!sameJson(portableMcp, projectedMcp)) {
        errors.push(`${name}: ${COPILOT_NAMESPACE}/mcp.portable.json drifted from projected .mcp.copilot.json`);
      }
    }
  }
  return errors;
}

function run({ repoRoot, plugins = PLUGINS, stdout = process.stdout, stderr = process.stderr } = {}) {
  const failures = [];
  for (const name of plugins) {
    const { plugin, mcp, errors } = checkPlugin(name, { repoRoot });
    const artifactErrors = checkPortableArtifacts(name, { repoRoot });
    const allErrors = [...errors, ...artifactErrors];
    failures.push(...allErrors);
    const extensionKeys = Object.keys(plugin.extensions?.[COPILOT_NAMESPACE] ?? {});
    stdout.write(`${name}: ${allErrors.length === 0 ? "ok" : "FAILED"} (Agent Plugins 1.0.0 preview; ${Object.keys(mcp?.mcpServers ?? {}).length} MCP servers; ${extensionKeys.length} host fields under extensions)\n`);
  }
  for (const failure of failures) stderr.write(`${failure}\n`);
  return failures.length === 0 ? 0 : 1;
}

module.exports = { PLUGINS, checkPlugin, checkPortableArtifacts, projectManifest, run, validateMcpJson, validatePluginJson };

if (require.main === module) process.exitCode = run();
