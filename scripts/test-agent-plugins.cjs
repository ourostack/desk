#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const preview = require("./check-agent-plugins-preview.cjs");
const watch = require("./check-agent-plugins-1-1.cjs");

const repoRoot = path.resolve(__dirname, "..");

// Portable 1.0.0 preview: every shipped plugin passes, malformed projections fail.
for (const name of preview.PLUGINS) {
  const { errors, plugin } = preview.checkPlugin(name, { repoRoot });
  assert.deepEqual(errors, [], `${name} projects cleanly`);
  assert.equal(plugin.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  for (const key of ["agents", "skills", "hooks", "activation", "mcpServers"]) assert.equal(key in plugin, false, `${name}: ${key} lives under extensions`);
}
const desk = preview.checkPlugin("desk", { repoRoot });
assert.equal(desk.mcp.$schema, "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
for (const server of Object.values(desk.mcp.mcpServers)) {
  assert.equal(server.cwd, "./");
  assert.ok(server.args.every((arg) => !arg.includes("COPILOT_PLUGIN_ROOT")) && server.args[0].startsWith("${PLUGIN_ROOT}/"));
}
assert.ok(desk.plugin.extensions["com.github.copilot"].agents);

const good = { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "desk", version: "1.0.0", author: { name: "x" } };
assert.deepEqual(preview.validatePluginJson(good), []);
for (const [bad, pattern] of [
  [{ ...good, $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json" }, /\$schema must be/u],
  [{ ...good, skills: "./skills/" }, /unexpected top-level key "skills"/u],
  [{ ...good, name: "Desk" }, /name must be/u],
  [{ ...good, name: "a--b" }, /name must be/u],
  [{ ...good, name: "x".repeat(65) }, /name must be/u],
  [{ ...good, author: { name: "x", nick: "y" } }, /author\.nick/u],
  [{ ...good, keywords: [1] }, /keywords/u],
  [{ ...good, extensions: { "com.github.copilot": "no" } }, /extensions\["com.github.copilot"\]/u],
  [{ name: "desk" }, /\$schema must be/u],
]) {
  assert.match(preview.validatePluginJson(bad).join("\n"), pattern);
}
const mcpGood = {
  $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  mcpServers: { a: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/x.cjs"], env: {}, cwd: "./" } },
};
assert.deepEqual(preview.validateMcpJson(mcpGood), []);
for (const [server, pattern] of [
  [{ type: "stdio", command: "node", cwd: "mcp" }, /cwd must start with/u],
  [{ type: "stdio", command: "node", args: ["${COPILOT_PLUGIN_ROOT}/x"] }, /COPILOT_PLUGIN_ROOT/u],
  [{ type: "stdio", command: "node", env: { PLUGIN_ROOT: "x" } }, /must not set PLUGIN_ROOT/u],
  [{ type: "stdio", command: "" }, /command must be/u],
  [{ type: "stdio", command: "node", url: "x" }, /unexpected key "url"/u],
  [{ type: "streamable-http" }, /url must be/u],
  [{ command: "node" }, /type must be/u],
]) {
  assert.match(preview.validateMcpJson({ ...mcpGood, mcpServers: { a: server } }).join("\n"), pattern);
}
assert.match(preview.validateMcpJson({ ...mcpGood, extra: 1 }).join("\n"), /unexpected top-level key "extra"/u);

function fixtureRepo(schema) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ap-watch-"));
  fs.mkdirSync(path.join(root, "plugins/desk"), { recursive: true });
  fs.writeFileSync(path.join(root, "plugins/desk/plugin.json"), JSON.stringify({ name: "desk", ...(schema ? { $schema: schema } : {}) }));
  return root;
}

const spec = (status) => `# Agent Plugins 1.1.0\n\n**Status: ${status}**\n`;
function fakeFetch({ status = "Working Draft", tags = [], schemaCode = 404, specCode = 200 } = {}) {
  return async (url) => {
    const reply = (code, body = "") => ({ ok: code >= 200 && code < 300, status: code, text: async () => body, json: async () => body });
    if (url.endsWith("/spec/1.1.0.md")) return reply(specCode, spec(status));
    if (url.includes("/git/matching-refs/tags/")) {
      const tag = url.split("/tags/")[1];
      return reply(200, tags.includes(tag) ? [{ ref: `refs/tags/${tag}` }] : tags.includes(`${tag}-rc1`) ? [{ ref: `refs/tags/${tag}-rc1` }] : []);
    }
    if (url.endsWith("/1.1.0/plugin.schema.json")) return reply(schemaCode);
    throw new Error(`unexpected ${url}`);
  };
}
function fakeGh(existing = []) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args[1] === "list") return JSON.stringify(existing);
    return "https://github.com/ourostack/desk/issues/9999\n";
  };
  return { gh, calls };
}
async function runMain({ repo = fixtureRepo(), fetchImpl = fakeFetch(), existing = [], env = {} } = {}) {
  const { gh, calls } = fakeGh(existing);
  let out = "";
  let err = "";
  const code = await watch.main({ repoRoot: repo, fetchImpl, gh, env, stdout: { write: (t) => { out += t; } }, stderr: { write: (t) => { err += t; } } });
  return { code, out, err, calls, created: calls.filter((c) => c[1] === "create") };
}

(async () => {
  assert.equal(watch.parseStatus("x\n**Status: Working Draft**\n"), "Working Draft");
  assert.equal(watch.parseStatus("no status"), null);

  // Still a working draft: clean exit, no issue.
  let result = await runMain();
  assert.equal(result.code, 0);
  assert.match(result.out, /still a working draft/u);
  assert.equal(result.calls.length, 0);

  // A tag-prefixed pre-release is not the release.
  result = await runMain({ fetchImpl: fakeFetch({ tags: ["v1.1.0-rc1"] }) });
  assert.equal(result.created.length, 0);

  // Each signal alone opens the issue, with the labeled title and checklist.
  for (const [options, evidence] of [
    [{ status: "Published" }, /status is "Published"/u],
    [{ status: "Release Candidate" }, /Release Candidate/u],
    [{ tags: ["v1.1.0"] }, /tag v1.1.0 exists/u],
    [{ tags: ["1.1.0"] }, /tag 1.1.0 exists/u],
    [{ schemaCode: 200 }, /returns HTTP 200/u],
  ]) {
    result = await runMain({ fetchImpl: fakeFetch(options) });
    assert.equal(result.code, 0);
    assert.equal(result.created.length, 1);
    const args = result.created[0];
    assert.equal(args[args.indexOf("--title") + 1], "Adopt Agent Plugins 1.1.0 (published)");
    assert.equal(args[args.indexOf("--label") + 1], "enhancement");
    const body = args[args.indexOf("--body") + 1];
    assert.match(body, evidence);
    for (const needle of ["1.1.0/plugin.schema.json", "sessionEnd", "UserPromptSubmit", "extensions[\"com.github.copilot\"]", "${PLUGIN_ROOT}", "openclaw.mjs", "agency.json"]) {
      assert.ok(body.includes(needle), `issue body mentions ${needle}`);
    }
  }

  // Deduplication: an existing open or closed issue with the title stops a second one.
  for (const state of ["OPEN", "CLOSED"]) {
    result = await runMain({ fetchImpl: fakeFetch({ status: "Published" }), existing: [{ number: 7, title: watch.ISSUE_TITLE, state, url: "u" }] });
    assert.equal(result.code, 0);
    assert.equal(result.created.length, 0);
    assert.match(result.out, /already tracks/u);
  }
  result = await runMain({ fetchImpl: fakeFetch({ status: "Published" }), existing: [{ number: 8, title: "Something else", state: "OPEN", url: "u" }] });
  assert.equal(result.created.length, 1);

  // Self-disarm once Desk declares 1.1.0, even if a signal would fire; 1.0.0 does not disarm.
  result = await runMain({ repo: fixtureRepo("https://agent-plugins.org/schemas/1.1.0/plugin.schema.json"), fetchImpl: fakeFetch({ status: "Published" }) });
  assert.equal(result.code, 0);
  assert.match(result.out, /disarmed/u);
  assert.equal(result.calls.length, 0);
  result = await runMain({ repo: fixtureRepo("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"), fetchImpl: fakeFetch({ status: "Published" }) });
  assert.equal(result.created.length, 1);

  // Unreadable signals fail loudly instead of reading as "still a draft"; a fired signal still wins.
  result = await runMain({ fetchImpl: fakeFetch({ specCode: 500 }) });
  assert.equal(result.code, 1);
  assert.match(result.err, /spec-status/u);
  result = await runMain({ fetchImpl: fakeFetch({ specCode: 500, schemaCode: 200 }) });
  assert.equal(result.code, 0);
  assert.equal(result.created.length, 1);

  // The step summary is written when GitHub provides a file.
  const summaryFile = path.join(os.tmpdir(), `ap-summary-${process.pid}.md`);
  await runMain({ env: { GITHUB_STEP_SUMMARY: summaryFile } });
  assert.match(fs.readFileSync(summaryFile, "utf8"), /Agent Plugins 1.1.0 watch/u);
  fs.rmSync(summaryFile);

  // The checked-in repo is armed today (its live manifest has no 1.1.0 $schema).
  assert.equal(watch.isDisarmed({ repoRoot }), false);
  console.log("Agent Plugins preview and 1.1.0 watcher tests passed.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
