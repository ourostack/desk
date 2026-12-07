#!/usr/bin/env node
"use strict";

// Daily watcher for Agent Plugins 1.1.0 publication (.github/workflows/agent-plugins-1-1-watch.yml).
// Desk's live plugin.json stays on the legacy root shape until 1.1.0 is final, because the 1.0.0 `$schema` would move
// Copilot CLI and VS Code off legacy discovery only for hooks to move again. The first time any signal says 1.1.0 is
// out, this opens one issue labeled `enhancement`, which `Drain: ourostack/desk` picks up and hands to an agent.
// Exit 0: disarmed, nothing published yet, or the issue is open. Exit 1: no signal could be read.

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const SPEC_REPO = "agentplugins/agent-plugins-spec";
const SPEC_URL = `https://raw.githubusercontent.com/${SPEC_REPO}/main/spec/1.1.0.md`;
const SCHEMA_URL = "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json";
const TAG_REFS = ["v1.1.0", "1.1.0"];
const ISSUE_TITLE = "Adopt Agent Plugins 1.1.0 (published)";
const ISSUE_LABEL = "enhancement";

function isDisarmed({ repoRoot = path.resolve(__dirname, "..") } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugins/desk/plugin.json"), "utf8"));
  return typeof manifest.$schema === "string" && /\/schemas\/1\.1\.0\//u.test(manifest.$schema);
}

function parseStatus(markdown) {
  return /^\*\*Status:\s*([^*]+?)\s*\*\*/mu.exec(markdown)?.[1] ?? null;
}

// Each check returns { id, fired, detail } or { id, fired: false, error } when it could not be read.
async function checkSpecStatus(fetchImpl) {
  const response = await fetchImpl(SPEC_URL);
  if (!response.ok) return { id: "spec-status", fired: false, error: `${SPEC_URL} returned HTTP ${response.status}` };
  const status = parseStatus(await response.text());
  if (status === null) return { id: "spec-status", fired: false, error: `${SPEC_URL} has no "**Status: ...**" line` };
  const fired = !/^working draft$/iu.test(status);
  return { id: "spec-status", fired, detail: `1.1.0 spec status is "${status}" (${SPEC_URL})` };
}

async function checkTags(fetchImpl, headers) {
  for (const tag of TAG_REFS) {
    const url = `https://api.github.com/repos/${SPEC_REPO}/git/matching-refs/tags/${tag}`;
    const response = await fetchImpl(url, { headers });
    if (!response.ok) return { id: "release-tag", fired: false, error: `${url} returned HTTP ${response.status}` };
    const refs = await response.json();
    if (Array.isArray(refs) && refs.some((ref) => ref.ref === `refs/tags/${tag}`)) {
      return { id: "release-tag", fired: true, detail: `tag ${tag} exists on ${SPEC_REPO} (https://github.com/${SPEC_REPO}/releases/tag/${tag})` };
    }
  }
  return { id: "release-tag", fired: false, detail: `no ${TAG_REFS.join(" or ")} tag on ${SPEC_REPO}` };
}

async function checkSchema(fetchImpl) {
  const response = await fetchImpl(SCHEMA_URL);
  if (response.status === 404) return { id: "schema-url", fired: false, detail: `${SCHEMA_URL} returns 404` };
  if (response.status === 200) return { id: "schema-url", fired: true, detail: `${SCHEMA_URL} returns HTTP 200` };
  return { id: "schema-url", fired: false, error: `${SCHEMA_URL} returned HTTP ${response.status}` };
}

async function detectSignals({ fetchImpl = fetch, token } = {}) {
  const headers = { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const guarded = (id, check) => check().catch((error) => ({ id, fired: false, error: error instanceof Error ? error.message : String(error) }));
  return Promise.all([
    guarded("spec-status", () => checkSpecStatus(fetchImpl)),
    guarded("release-tag", () => checkTags(fetchImpl, headers)),
    guarded("schema-url", () => checkSchema(fetchImpl)),
  ]);
}

function issueBody(fired) {
  return `Agent Plugins 1.1.0 is no longer a working draft. The daily watcher (\`scripts/check-agent-plugins-1-1.cjs\`) saw:

${fired.map((signal) => `- ${signal.detail}`).join("\n")}

Spec: https://github.com/${SPEC_REPO}/blob/main/spec/1.1.0.md

Desk's live manifests were held on the legacy root shape until now, so adopting 1.1.0 is one move instead of two. Adoption checklist:

- [ ] Update \`plugin.json\` \`$schema\` to \`https://agent-plugins.org/schemas/1.1.0/plugin.schema.json\` in \`desk\`, \`crew\`, \`plain-language\` and \`superpowers\`. (Doing this on \`plugins/desk/plugin.json\` also disarms the watcher.)
- [ ] Move Copilot-specific \`agents/\`, \`activation\` and unsupported hook events into \`com.github.copilot/\` and \`extensions["com.github.copilot"]\` so Copilot CLI and VS Code discovery keeps working. \`sessionEnd\` is not one of the five portable 1.1.0 hook events (\`SessionStart\`, \`UserPromptSubmit\`, \`PreToolUse\`, \`PostToolUse\`, \`Stop\`).
- [ ] Migrate the five portable hook events to \`hooks/hooks.json\`, and the MCP configs to root \`mcp.json\` using \`\${PLUGIN_ROOT}\` and \`"cwd": "./"\`.
- [ ] Verify \`.claude-plugin/plugin.json\`, \`openclaw.plugin.json\` and \`openclaw.mjs\`, \`agency.json\`, and Copilot CLI, Claude Code and OpenClaw loads end to end.
- [ ] Point \`scripts/check-agent-plugins-preview.cjs\` at 1.1.0 (or retire it) and keep \`scripts/validate-skills.cjs\` green.
`;
}

function ghCli(args, spawn = spawnSync) {
  const result = spawn("gh", args, { encoding: "utf8" });
  if (result.error) throw new Error(`gh ${args.slice(0, 2).join(" ")} could not run: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

// One issue ever: an existing issue with this title, open or closed, stops a second one.
function ensureIssue({ repo, fired, gh }) {
  const found = JSON.parse(gh(["issue", "list", "--repo", repo, "--state", "all", "--search", `"${ISSUE_TITLE}" in:title`, "--json", "number,title,state,url"]));
  const existing = found.find((issue) => issue.title === ISSUE_TITLE);
  if (existing) return { created: false, number: existing.number, url: existing.url, state: existing.state };
  const url = gh(["issue", "create", "--repo", repo, "--title", ISSUE_TITLE, "--label", ISSUE_LABEL, "--body", issueBody(fired)]).trim();
  return { created: true, url };
}

async function main({
  repoRoot = path.resolve(__dirname, ".."),
  env = process.env,
  fetchImpl = fetch,
  gh = ghCli,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const summary = [];
  const finish = (code) => {
    const text = summary.join("\n") + "\n";
    stdout.write(text);
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, text);
    return code;
  };
  summary.push("## Agent Plugins 1.1.0 watch");
  if (isDisarmed({ repoRoot })) {
    summary.push("plugins/desk/plugin.json already declares a 1.1.0 `$schema`; the watcher is disarmed.");
    return finish(0);
  }
  const signals = await detectSignals({ fetchImpl, token: env.GITHUB_TOKEN || env.GH_TOKEN });
  for (const signal of signals) summary.push(`- ${signal.id}: ${signal.fired ? "FIRED" : "not yet"} — ${signal.detail ?? signal.error}`);
  const fired = signals.filter((signal) => signal.fired);
  if (fired.length === 0) {
    const errors = signals.filter((signal) => signal.error);
    if (errors.length > 0) {
      for (const signal of errors) stderr.write(`${signal.id}: ${signal.error}\n`);
      summary.push("No signal fired, and some could not be read, so this run cannot say 1.1.0 is still a working draft.");
      return finish(1);
    }
    summary.push("1.1.0 is still a working draft; no issue opened.");
    return finish(0);
  }
  const repo = env.GITHUB_REPOSITORY || "ourostack/desk";
  const issue = ensureIssue({ repo, fired, gh });
  summary.push(issue.created ? `Opened ${issue.url}.` : `Issue #${issue.number} (${issue.state}) already tracks the adoption; opened nothing.`);
  return finish(0);
}

module.exports = { ISSUE_LABEL, ISSUE_TITLE, SCHEMA_URL, SPEC_URL, detectSignals, ensureIssue, ghCli, isDisarmed, issueBody, main, parseStatus };

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
