"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { claudeDesk, isNewer } = require("./current-release.cjs");
const pluginRoot = path.resolve(__dirname, "../..");
const digest = text => createHash("sha256").update(text).digest("hex");
const SKILL = /^[a-z][a-z0-9-]{0,63}$/u;

function loadedSkill({ tool_name, tool_input, tool_response }) {
  if (tool_name !== "Skill" || typeof tool_input?.skill !== "string") return null;
  if (!tool_response || typeof tool_response !== "object" || tool_response.success === false || tool_response.is_error) return null;
  const command = tool_response.commandName ?? tool_input.skill;
  if (typeof command !== "string" || !command.startsWith("desk:")) return null;
  const name = command.slice(5);
  return SKILL.test(name) ? name : null;
}

function readSkill(dir, name) {
  const file = path.join(dir, "skills", name, "SKILL.md");
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > 1024 * 1024 || fs.realpathSync(file) !== file) return null;
    const text = fs.readFileSync(file, "utf8");
    return { file, text, hash: digest(text) };
  } catch {
    return null;
  }
}

// One small record per successful load, so parallel Skill calls cannot overwrite one another.
// The record never holds a prompt, a transcript, a path or instructions to feed back to Claude.
async function skillContext(payload) {
  const { hook_event_name: event, session_id: id, source } = payload;
  if (typeof id !== "string" || !id.trim() || payload.agent_id || require("../../mcp/src/factory/headless-flag.cjs").startupChangesNothing(process.env)) return "";
  const requested = event === "PostToolUse" ? loadedSkill(payload) : null;
  if (!requested && event !== "UserPromptSubmit" && !(event === "SessionStart" && ["resume", "compact", "clear"].includes(source))) return "";

  const desk = claudeDesk({ pluginRoot });
  if (!desk) return "";
  const current = desk.installed ?? desk.loaded;
  const { resolveDeskStateDir } = await import("../../mcp/src/runtime/last-start.js");
  const { assertNotRealStateUnderTest } = await import("../../mcp/src/runtime/test-state-guard.js");
  const dir = path.join(resolveDeskStateDir(), "claude-skills", digest(`${desk.origin}\0${id}`));
  assertNotRealStateUnderTest(dir);
  const { renameWithRetry } = await import("../../mcp/src/util/rename-retry.js");
  function record(name, loaded, hash, version) {
    const target = path.join(dir, name);
    const draft = `${target}.${process.pid}`;
    fs.writeFileSync(draft, JSON.stringify({ version, loaded, hash }), { flag: "wx", mode: 0o600 });
    try { renameWithRetry(draft, target); } catch (error) {
      fs.unlinkSync(draft);
      throw error;
    }
  }

  if (requested) {
    const loaded = readSkill(pluginRoot, requested);
    if (!loaded) return "";
    const latest = current.dir === pluginRoot ? loaded : readSkill(current.dir, requested);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      record(requested, loaded.hash, latest?.hash ?? loaded.hash, latest ? current.version : desk.loaded.version);
    } catch { /* Even without a writable record, correct this load. */ }
    if (!latest || latest.hash === loaded.hash) return "";
    const line = `Claude loaded different text for desk:${requested}. Follow Desk ${current.version} at ${latest.file} instead.`;
    // Claude replaces hook replies over 10,000 characters with a preview.
    return line.length + 2 + latest.text.length > 10000 ? `${line} Read that file before acting.` : `${line}\n\n${latest.text}`;
  }

  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return "";
  const changed = [];
  for (const name of fs.readdirSync(dir)) {
    if (!SKILL.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.size > 256) continue;
      const prior = JSON.parse(fs.readFileSync(file, "utf8"));
      if (![prior.loaded, prior.hash].every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash))) continue;
      if (event === "SessionStart" && source === "clear") {
        fs.unlinkSync(file);
        continue;
      }
      // SessionStart doesn't say which Skill results Claude replayed. A new context may have lost the previous correction.
      const restored = event === "SessionStart" && prior.loaded !== prior.hash;
      if (current.version === prior.version && !restored) continue;
      // A session copy proves what Claude loaded, not an install change in either direction.
      if (!desk.installed && current.version !== prior.version) continue;
      if (current.fromCopy && isNewer(prior.version, current.version)) continue;
      const latest = readSkill(current.dir, name);
      if (!latest) continue;
      if (current.version !== prior.version) record(name, prior.loaded, latest.hash, current.version);
      if (restored || latest.hash !== prior.hash) changed.push(`desk:${name}: ${latest.file}`);
    } catch { /* An unreadable record cannot establish that this skill changed. */ }
  }
  if (!changed.length) return "";
  const reason = event === "SessionStart" ? "Claude may have restored outdated skill text." : "These Desk skills changed.";
  return `${reason} Before your next action, read and follow these files from Desk ${current.version}:\n${changed.join("\n")}`;
}

module.exports = { skillContext };
