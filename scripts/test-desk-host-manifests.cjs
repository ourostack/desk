#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const defaultRepoRoot = path.resolve(__dirname, "..");
const defaultMcpRoot = path.join(defaultRepoRoot, "plugins", "desk", "mcp");
// The bundle generator is a build tool outside the shipped plugin; a fixture repository still checks against this one.
const copilotBundleModule = path.join(defaultRepoRoot, "tools", "desk-build", "activation", "copilot-bundle.js");
const activationManifestPath = "plugins/desk/activation/desk.activation.json";
const copilotBundlePath = "plugins/desk/activation/copilot-root.flattened-bundle.json";
const evidencePath = "plugins/desk/activation/host-capability-evidence.md";
const supportMatrixPath = "plugins/desk/activation/support-matrix.json";
const requiredEvidenceColumns = [
  "host_id",
  "surface",
  "disposition",
  "source_paths",
  "evidence_command_or_doc",
  "unsupported_primitives",
  "fallback_behavior",
];

function readText(repoRoot, relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function readJson(repoRoot, relativePath) {
  return JSON.parse(readText(repoRoot, relativePath));
}

// The loose-skill catalog ships elsewhere; a repository may omit it.
function readJsonIfPresent(repoRoot, relativePath) {
  return fs.existsSync(path.join(repoRoot, relativePath)) ? readJson(repoRoot, relativePath) : undefined;
}

function splitMarkdownRow(row) {
  return row.trim().replace(/^\|/u, "").replace(/\|$/u, "")
    .split("|")
    .map((cell) => cell.trim());
}

function splitList(value) {
  if (value === "none") return [];
  return value.replace(/^none$/u, "")
    .split(";")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseEvidenceTable(content) {
  const tableRows = content.split(/\r?\n/u).filter((line) => line.startsWith("|"));
  const columns = splitMarkdownRow(tableRows[0] ?? "");
  if (!sameJson(columns, requiredEvidenceColumns)) {
    throw new Error(`support-matrix evidence columns drifted in ${evidencePath}`);
  }
  return tableRows.slice(2).map((line) => {
    const values = splitMarkdownRow(line);
    const row = Object.fromEntries(columns.map((column, index) => [column, values[index] ?? ""]));
    return {
      ...row,
      source_paths: splitList(row.source_paths),
      unsupported_primitives: splitList(row.unsupported_primitives),
    };
  });
}

function expectedSupportMatrix(repoRoot) {
  return {
    schema_version: 1,
    generated_from: {
      activation_manifest: activationManifestPath,
      host_capability_evidence: evidencePath,
    },
    hosts: parseEvidenceTable(readText(repoRoot, evidencePath)),
  };
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${stableStringify(value[key])}`
    )).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameJson(left, right) {
  return stableStringify(left) === stableStringify(right);
}

function countOccurrences(value, phrase) {
  return value.split(phrase).length - 1;
}

function assertLightweightCopilotStartupHookSource(source, errors) {
  if (!/const foundationPath = path\.join\(pluginRoot,\s*"skills",\s*"using-desk",\s*"SKILL\.md"\);/u.test(source)) {
    errors.push("startup-composition Copilot hook must read the canonical using-desk skill at runtime");
  }
  // The hook may drop the frontmatter, and nothing else, before trimming.
  if (!/const foundation = fs\.readFileSync\(foundationPath,\s*"utf8"\)(?:\.replace\(\/\^---[^\n]*?\/u,\s*""\))?\.trimEnd\(\);/u.test(source)) {
    errors.push("startup-composition Copilot hook must read only the canonical using-desk skill body");
  }
  const readCount = (source.match(/\breadFileSync\(/gu) ?? []).length;
  if (readCount !== 1) {
    errors.push(`startup-composition Copilot hook must keep exactly one local file read; found ${readCount}`);
  }
  if (/\b(?:spawnSync|execSync|execFileSync|fork|fetch)\b/u.test(source)) {
    errors.push("startup-composition Copilot hook must not execute commands or fetch network resources");
  }
  if (/"node:(?:child_process|http|https|net|dns|tls)"/u.test(source)) {
    errors.push("startup-composition Copilot hook must stay local-only and avoid network or process modules");
  }
  if (/\b(?:readdirSync|opendirSync|globSync|task\.md)\b/u.test(source)) {
    errors.push("startup-composition Copilot hook must not scan workspace or task files");
  }
  if (/path\.join\([^)]*"skills"[^)]*"(?:session-start|session-start-migrations|rfc[^"]*|first-run-bootstrap)"/iu.test(source)) {
    errors.push("startup-composition Copilot hook must not read onboarding, migration, session-start, or RFC files");
  }
}

function skillBody(value) {
  return value.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/u, "").trim();
}

function pushMismatch(errors, label, actual, expected) {
  if (!sameJson(actual, expected)) {
    errors.push(`${label} drift: committed host-facing artifact does not match generated expectation`);
  }
}

function findActivationDependency(activation, id) {
  return activation.dependencies.find((dependency) => dependency.id === id);
}

function checkSupportMatrix({ repoRoot, errors, checked }) {
  checked.push("support-matrix");
  const activation = readJson(repoRoot, activationManifestPath);
  const evidenceRows = parseEvidenceTable(readText(repoRoot, evidencePath));
  const matrix = readJson(repoRoot, supportMatrixPath);
  pushMismatch(errors, "support-matrix", matrix, expectedSupportMatrix(repoRoot));

  for (const hostSupport of activation.host_support) {
    const row = evidenceRows.find((candidate) => candidate.host_id === hostSupport.host);
    if (!row) {
      errors.push(`support-matrix missing evidence row for ${hostSupport.host}`);
    } else {
      if (!row.disposition.startsWith(`${hostSupport.status}-`)) {
        errors.push(`support-matrix evidence disposition drift for ${hostSupport.host}`);
      }
      if (row.fallback_behavior !== hostSupport.fallback_behavior) {
        errors.push(`support-matrix fallback drift for ${hostSupport.host}`);
      }
    }
  }
}

async function checkCopilotBundle({ repoRoot, methodId, errors, checked }) {
  checked.push("copilot-bundle");
  const { buildCopilotBundle, validateCopilotPackagingContract } = await import(pathToFileURL(copilotBundleModule).href);
  const activation = readJson(repoRoot, activationManifestPath);
  const bundle = readJson(repoRoot, copilotBundlePath);
  pushMismatch(errors, "copilot-bundle", bundle, buildCopilotBundle({ activation }));

  checked.push("copilot-plugin-metadata");
  const contractErrors = validateCopilotPackagingContract({
    activation,
    bundle,
    deskPlugin: readJson(repoRoot, "plugins/desk/plugin.json"),
    [methodId === "superpowers" ? "superpowersPlugin" : "workSuitePlugin"]: readJson(repoRoot, `plugins/${methodId}/plugin.json`),
    plainLanguagePlugin: readJson(repoRoot, "plugins/plain-language/plugin.json"),
  });
  if (contractErrors.length > 0) {
    errors.push(`copilot-plugin-metadata drift: ${contractErrors.join("; ")}`);
  }
}

function checkClaudePlugin({ repoRoot, methodId, errors, checked }) {
  checked.push("claude-plugin");
  const activation = readJson(repoRoot, activationManifestPath);
  const deskPlugin = readJson(repoRoot, "plugins/desk/.claude-plugin/plugin.json");
  const methodPlugin = readJson(repoRoot, `plugins/${methodId}/.claude-plugin/plugin.json`);
  const methodLabel = methodId === "superpowers" ? "Superpowers" : "Work Suite";
  const plainLanguagePlugin = readJson(repoRoot, "plugins/plain-language/.claude-plugin/plugin.json");
  const claudeActivation = activation.host_activation?.claude;
  const methodLock = findActivationDependency(activation, methodId)?.lock?.version;
  const plainLanguageLock = findActivationDependency(activation, "plain-language")?.lock?.version;

  if (deskPlugin.version !== activation.version) {
    errors.push("claude-plugin Desk version drift");
  }
  if (!Array.isArray(deskPlugin.agents) || !deskPlugin.agents.includes("./agents/worker.md")) {
    errors.push("claude-plugin worker exposure drift");
  }
  if (deskPlugin.skills !== "./skills/" || deskPlugin.mcpServers !== "./.mcp.claude-codex.json") {
    errors.push("claude-plugin Desk surfaces drift");
  }
  // The worker agent body carries identity; a forced output style would load a second copy on the main thread.
  if (Object.hasOwn(deskPlugin, "outputStyles") || fs.existsSync(path.join(repoRoot, "plugins/desk/output-styles"))) {
    errors.push("claude-plugin retired output style present");
  }
  if (deskPlugin.dependencies?.[0]?.name !== methodId || deskPlugin.dependencies?.[0]?.version !== findActivationDependency(activation, methodId)?.version_range) {
    errors.push(`claude-plugin ${methodLabel} dependency drift`);
  }
  if (claudeActivation?.dependencies?.[methodId]?.version !== methodPlugin.version) {
    errors.push(`claude-plugin ${methodLabel} activation dependency version drift`);
  }
  if (methodPlugin.version !== methodLock) {
    errors.push(`claude-plugin ${methodLabel} provider lock drift`);
  }
  if (
    deskPlugin.dependencies?.[1]?.name !== "plain-language" ||
    deskPlugin.dependencies?.[1]?.version !== findActivationDependency(activation, "plain-language")?.version_range
  ) {
    errors.push("claude-plugin Plain Language dependency drift");
  }
  if (plainLanguagePlugin.version !== plainLanguageLock) {
    errors.push("claude-plugin Plain Language provider lock drift");
  }
  if (claudeActivation?.targets?.["desk:worker"]?.source !== "agents/worker.md") {
    errors.push("claude-plugin activation worker source drift");
  }
}

function validateFactoryHooks(claude, copilot) {
  const errors = [];
  // Session end is one command per host (session-end.cjs runs the unpushed check in one detached worker, which PowerShell starts itself). The per-turn event registers
  // only the lightweight turn-end gate (turn-end.cjs): since Epoch 3 no factory hook runs at session start or after a turn.
  const sessionEnd = {
    claude: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/session-end.cjs" claude', timeout: 5 }] }],
    copilot: [{ type: "command", bash: 'node "${PLUGIN_ROOT}/hooks/session-end.cjs" copilot', powershell: 'try { $deskInput = [IO.StreamReader]::new([Console]::OpenStandardInput()).ReadToEnd(); $env:DESK_SESSION_END = \'{\' + ([regex]::Matches($deskInput, \'"(?:cwd|reason)"\\s*:\\s*"(?:[^"\\\\]|\\\\.)*"\') -join \',\') + \'}\'; $deskStart = [Diagnostics.ProcessStartInfo]::new((Get-Command node -CommandType Application -TotalCount 1 -ErrorAction Stop).Source, "`"${PLUGIN_ROOT}/hooks/session-end.cjs`" copilot --worker"); $deskStart.UseShellExecute = $true; $deskStart.WindowStyle = \'Hidden\'; [void][Diagnostics.Process]::Start($deskStart) } catch { node "${PLUGIN_ROOT}/hooks/session-end.cjs" copilot }', timeoutSec: 3 }],
  };
  if (!sameJson(claude.hooks?.SessionEnd, sessionEnd.claude)) errors.push("factory-hooks SessionEnd must register only session-end.cjs, which runs the unpushed check (M4-6 Part 3)");
  if (!sameJson(copilot.hooks?.sessionEnd, sessionEnd.copilot)) errors.push("factory-hooks sessionEnd must register only session-end.cjs, which runs the unpushed check (M4-6 Part 3)");
  const turnEnd = {
    claude: [{ hooks: [{ type: "command", command: 'desk_host=claude; desk_root="${CLAUDE_PLUGIN_ROOT}"; if [ -r "${CLAUDE_PLUGIN_ROOT}/hooks/turn-end.sh" ]; then . "${CLAUDE_PLUGIN_ROOT}/hooks/turn-end.sh"; fi', timeout: 10 }] }],
    copilot: [{ type: "command", bash: 'desk_host=copilot; desk_root="${PLUGIN_ROOT}"; if [ -r "${PLUGIN_ROOT}/hooks/turn-end.sh" ]; then . "${PLUGIN_ROOT}/hooks/turn-end.sh"; fi', powershell: 'node "${PLUGIN_ROOT}/hooks/turn-end.cjs" copilot', timeoutSec: 10 }],
  };
  if (!sameJson(claude.hooks?.Stop, turnEnd.claude)) errors.push("factory-hooks Stop must register only the turn-end gate (turn-end.cjs): the factory has no per-turn hook (Epoch 3)");
  if (!sameJson(copilot.hooks?.agentStop, turnEnd.copilot)) errors.push("factory-hooks agentStop must register only the turn-end gate (turn-end.cjs): the factory has no per-turn hook (Epoch 3)");
  return errors;
}

function parseFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/u);
  if (!match) return {};
  return Object.fromEntries(match[1]
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => {
      const [key, ...rest] = line.split(":");
      return [key.trim(), rest.join(":").trim().replace(/^"|"$/gu, "")];
    }));
}

function checkWorkerSources({ repoRoot, errors, checked }) {
  checked.push("worker-sources");
  const claudeWorker = readText(repoRoot, "plugins/desk/agents/worker.md");
  const copilotWorker = readText(repoRoot, "plugins/desk/agents/worker.agent.md");
  const plainLanguage = readText(repoRoot, "plugins/plain-language/skills/plain-language/SKILL.md");
  const workerFacts = [
    ["claude", parseFrontmatter(claudeWorker).name],
    ["copilot", parseFrontmatter(copilotWorker).name],
  ];

  for (const [host, name] of workerFacts) {
    if (name !== "worker") {
      errors.push(`worker-sources ${host} worker name drift`);
    }
  }
  for (const [host, body] of [
    ["claude", claudeWorker],
    ["copilot", copilotWorker],
  ]) {
    if (!body.includes("I'm **worker**") || !body.includes("$DESK")) {
      errors.push(`worker-sources ${host} body drift`);
    }
  }
  if (!claudeWorker.includes("desk:session-start")) {
    errors.push("worker-sources claude session-start prompt drift");
  }
  // The bodies carry identity and context only; each rule lives in its owning foundation or skill.
  for (const [surface, body] of [
    ["claude", claudeWorker],
    ["copilot", copilotWorker],
  ]) {
    if (!body.includes("using-desk")) {
      errors.push(`worker-sources ${surface} using-desk activation drift`);
    }
  }
  // Restated rules in the bodies are rejected by scripts/test-desk-contracts.cjs, which names each owner.
  // Plain Language owns the hard-wrap rule; Desk no longer ships a principles file.
  if (!plainLanguage.includes("Never hard-wrap authored prose") || !plainLanguage.includes("changed in the current task")) {
    errors.push("worker-sources plain-language no-hard-wrap rule drift");
  }
  if (fs.existsSync(path.join(repoRoot, "plugins/desk/principles.md"))) {
    errors.push("worker-sources retired principles file present");
  }
}

// observer is worker's sibling: registered on every host worker is, never the default, identity only.
const observerSources = Object.freeze({
  claude: "agents/observer.md",
  copilot: "agents/observer.agent.md",
});

function checkObserverSources({ repoRoot, errors, checked }) {
  checked.push("observer-sources");
  for (const [host, source] of Object.entries(observerSources)) {
    const file = `plugins/desk/${source}`;
    const body = fs.existsSync(path.join(repoRoot, file)) ? readText(repoRoot, file) : "";
    const name = parseFrontmatter(body).name;
    if (name !== "observer") {
      errors.push(`observer-sources ${host} observer name drift`);
    }
    if (!body.includes("I'm **observer**") || !body.includes("using-desk")) {
      errors.push(`observer-sources ${host} body drift`);
    }
  }
  const claudePlugin = readJson(repoRoot, "plugins/desk/.claude-plugin/plugin.json");
  if (!Array.isArray(claudePlugin.agents) || !claudePlugin.agents.includes(`./${observerSources.claude}`)) {
    errors.push("observer-sources claude exposure drift");
  }
  const activation = readJson(repoRoot, activationManifestPath);
  const target = activation.provides?.activation_targets?.find((entry) => entry.id === "desk:observer");
  if (!sameJson(target?.entrypoints, observerSources) || target?.default === true) {
    errors.push("observer-sources activation target drift");
  }
  for (const [host, targets] of [
    ["claude", activation.host_activation?.claude?.targets],
    ["copilot", readJson(repoRoot, "plugins/desk/plugin.json").activation?.copilot?.targets],
  ]) {
    const observer = targets?.["desk:observer"];
    if (observer?.source !== observerSources[host] || observer?.default !== false) {
      errors.push(`observer-sources ${host} activation target drift`);
    }
  }
}

function checkHumanizePackaging({ repoRoot, errors, checked }) {
  checked.push("humanize-skill");
  // The vendored humanize guidance lives beside operator-voice-comments, which owns the voice rules, with its MIT license.
  const deskSkillRoot = path.join(repoRoot, "plugins", "desk", "skills", "operator-voice-comments");
  const standaloneSkillRoot = path.join(repoRoot, "skills", "humanize");
  const manifest = readJsonIfPresent(repoRoot, "manifest.json") ?? { skills: [] };

  for (const file of ["human-voice.md", "LICENSE-humanize"]) {
    if (!fs.existsSync(path.join(deskSkillRoot, file))) {
      errors.push(`humanize-skill Desk bundle missing ${file}`);
    }
  }
  // `humanize` has no skill of its own; the guidance has one home beside the voice rules.
  if (fs.existsSync(path.join(repoRoot, "plugins", "desk", "skills", "humanize"))) {
    errors.push("humanize-skill pointer skill present; the guidance lives under operator-voice-comments");
  }
  if (fs.existsSync(standaloneSkillRoot)) {
    errors.push("humanize-skill remains in the standalone skill catalog");
  }
  if (manifest.skills.some((skill) => skill.name === "humanize")) {
    errors.push("humanize-skill remains exported from the standalone manifest");
  }
}

// The startup hooks read Desk and factory state under HOME and XDG_STATE_HOME and may start detached work, so each run gets its own throwaway home and never touches the operator's.
function isolatedHome(scratch) {
  const home = path.join(scratch, "home");
  fs.mkdirSync(home, { recursive: true });
  return { HOME: home, USERPROFILE: home, XDG_STATE_HOME: path.join(home, ".local", "state"), XDG_CACHE_HOME: path.join(home, ".cache"), XDG_CONFIG_HOME: path.join(home, ".config") };
}

function effectiveClaudeStartup(repoRoot) {
  const deskRoot = fs.mkdtempSync(path.join(os.tmpdir(), "desk-claude-startup-"));
  try {
    const result = spawnSync(
      process.execPath,
      [path.join(repoRoot, "plugins", "desk", "hooks", "claude-session-start.cjs")],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          ...isolatedHome(deskRoot),
          CLAUDE_PLUGIN_ROOT: path.join(repoRoot, "plugins", "desk"),
          DESK: deskRoot,
        },
      },
    );
    if (result.status !== 0) {
      throw new Error(`Claude SessionStart hook failed: ${result.stderr.trim()}`);
    }
    const payload = JSON.parse(result.stdout);
    return payload.hookSpecificOutput?.additionalContext ?? "";
  } finally {
    fs.rmSync(deskRoot, { recursive: true, force: true });
  }
}

function effectiveCopilotStartup(repoRoot) {
  const pluginRoot = path.join(repoRoot, "plugins", "desk");
  const plugin = readJson(repoRoot, "plugins/desk/plugin.json");
  if (plugin.hooks !== "./hooks/copilot-hooks.json") {
    throw new Error("Desk Copilot plugin must register ./hooks/copilot-hooks.json");
  }

  const hookManifest = readJson(repoRoot, path.posix.join("plugins/desk", plugin.hooks));
  if (hookManifest.version !== 1) {
    throw new Error("Desk Copilot hook manifest must use version 1");
  }

  const sessionStartHooks = hookManifest.hooks?.sessionStart;
  if (!Array.isArray(sessionStartHooks) || sessionStartHooks.length !== 1) {
    throw new Error("Desk Copilot hook manifest must configure exactly one sessionStart hook");
  }

  const command = sessionStartHooks[0]?.bash;
  if (typeof command !== "string" || command.length === 0) {
    throw new Error("Desk Copilot sessionStart hook must configure a bash command");
  }

  const pluginData = fs.mkdtempSync(path.join(os.tmpdir(), "desk-copilot-startup-"));
  try {
    const result = spawnSync("bash", ["-lc", command], {
      cwd: pluginRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        ...isolatedHome(pluginData),
        COPILOT_PLUGIN_DATA: pluginData,
        DESK: path.join(pluginData, "desk"),
        PLUGIN_ROOT: pluginRoot,
      },
    });
    if (result.status !== 0) {
      throw new Error(`Copilot sessionStart hook failed: ${result.stderr.trim()}`);
    }
    const payload = JSON.parse(result.stdout);
    return payload.additionalContext ?? "";
  } finally {
    fs.rmSync(pluginData, { recursive: true, force: true });
  }
}

async function checkStartupComposition({ repoRoot, mcpRoot, errors, checked }) {
  checked.push("startup-composition");
  const manifest = readJson(repoRoot, activationManifestPath);
  const activationTarget = manifest.provides.activation_targets.find((target) => (
    target.id === "desk:worker"
  ));
  if (!sameJson(activationTarget?.startup, {
    foundation: "skills/using-desk/SKILL.md",
    authoritative_scan: "skills/session-start/SKILL.md",
  })) {
    errors.push("startup-composition desk:worker startup contract drift");
  }
  const startups = [["claude", effectiveClaudeStartup(repoRoot)]];
  try {
    startups.push(["copilot", effectiveCopilotStartup(repoRoot)]);
  } catch (error) {
    errors.push(`startup-composition copilot hook execution failed: ${error.message}`);
  }
  const foundation = skillBody(readText(
    repoRoot,
    "plugins/desk/skills/using-desk/SKILL.md",
  ));
  const installedRfc = {
    claude: path.join(repoRoot, "plugins", "desk", "docs", "agentic-engineering-v3-rfc.md"),
    copilot: path.join(repoRoot, "plugins", "desk", "docs", "agentic-engineering-v3-rfc.md"),
  };
  for (const [host, startup] of startups) {
    const foundationCount = countOccurrences(startup, foundation);
    if (foundationCount !== 1) {
      errors.push(`startup-composition ${host} must include the canonical using-desk body exactly once; found ${foundationCount}`);
    }
    // The foundation names the RFC only through this line, so the path must be the installed one and must exist.
    const rfcLines = startup.split("\n").filter((line) => line.startsWith("Desk RFC:"));
    if (rfcLines.length !== 1 || rfcLines[0] !== `Desk RFC: ${installedRfc[host]}` || !fs.existsSync(path.resolve(repoRoot, installedRfc[host]))) {
      errors.push(`startup-composition ${host} must carry one Desk RFC line naming the installed RFC that exists; found ${JSON.stringify(rfcLines)}`);
    }
    for (const phrase of [
      "Within the human's intent",
      "own execution, verification and recovery",
      "Never be silently confused",
    ]) {
      const count = countOccurrences(startup, phrase);
      if (count !== 1) {
        errors.push(`startup-composition ${host} must include "${phrase}" exactly once; found ${count}`);
      }
    }
  }

  const copilotWorker = readText(repoRoot, "plugins/desk/agents/worker.agent.md");
  if (copilotWorker.includes(foundation)) {
    errors.push("startup-composition Copilot agent body must not duplicate the canonical using-desk body");
  }
  if (/Compact working foundation carried once in this Copilot agent source/u.test(copilotWorker)) {
    errors.push("startup-composition Copilot agent source must not claim it carries using-desk inline");
  }
  if (!/sessionStart` hook injects the full `using-desk` foundation exactly once/u.test(copilotWorker)) {
    errors.push("startup-composition Copilot agent source must describe runtime injection from the Desk-owned sessionStart hook");
  }

  const sessionStartHook = readText(repoRoot, "plugins/desk/hooks/claude-session-start.cjs");
  // A hook-side partial scan duplicates desk:session-start, adds boot work, and can disagree with synchronized workspace state.
  if (/find\s+.*task\.md|(^|[;&|]\s*|\$\()\s*(git|gh|curl)\s/mu.test(sessionStartHook)) {
    errors.push("startup-composition Claude hook must not scan tasks or run git, gh, or curl");
  }
  const copilotSessionStartHook = readText(repoRoot, "plugins/desk/hooks/copilot-session-start.cjs");
  assertLightweightCopilotStartupHookSource(copilotSessionStartHook, errors);
  const sessionStartSkill = readText(repoRoot, "plugins/desk/skills/session-start/SKILL.md");
  if (!/authoritative.*scan/iu.test(sessionStartSkill)) {
    errors.push("startup-composition desk:session-start must declare the authoritative scan");
  }
}

async function verifyDeskHostManifests(options = {}) {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const mcpRoot = options.mcpRoot ?? path.join(repoRoot, "plugins", "desk", "mcp");
  const io = options.io ?? {
    stdout: process.stdout,
    stderr: process.stderr,
  };
  const errors = [];
  const checked = [];

  try {
    const { selectEngineeringMethod } = await import(pathToFileURL(
      path.join(mcpRoot, "src", "activation", "validate.js"),
    ).href);
    const activation = readJson(repoRoot, activationManifestPath);
    const methodId = selectEngineeringMethod(activation.provides.activation_targets.find((target) => target.id === "desk:worker").depends_on);
    checkSupportMatrix({ repoRoot, errors, checked });
    await checkCopilotBundle({ repoRoot, methodId, errors, checked });
    checkClaudePlugin({ repoRoot, methodId, errors, checked });
    checked.push("factory-hooks");
    errors.push(...validateFactoryHooks(readJson(repoRoot, "plugins/desk/hooks/hooks.json"), readJson(repoRoot, "plugins/desk/hooks/copilot-hooks.json")));
    checkWorkerSources({ repoRoot, errors, checked });
    checkObserverSources({ repoRoot, errors, checked });
    checkHumanizePackaging({ repoRoot, errors, checked });
    await checkStartupComposition({ repoRoot, mcpRoot, errors, checked });
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  if (errors.length > 0) {
    io.stderr.write("Desk host manifest verification failed\n");
    for (const error of errors) io.stderr.write(`- ${error}\n`);
  } else {
    io.stdout.write(`Desk host manifests verified for ${checked.join(", ")}\n`);
  }
  return {
    ok: errors.length === 0,
    errors,
    checked,
  };
}

async function runCli(options = {}) {
  try {
    const result = await verifyDeskHostManifests(options);
    return result.ok ? 0 : 1;
  } catch (error) {
    const io = options.io ?? { stderr: process.stderr };
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (require.main === module) {
  runCli().then((exitCode) => {
    process.exitCode = exitCode;
  });
}

module.exports = {
  defaultMcpRoot,
  defaultRepoRoot,
  runCli,
  verifyDeskHostManifests,
  validateFactoryHooks,
};
