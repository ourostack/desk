"use strict";

// Claude can keep an earlier tools/list entry even after another ToolSearch. SessionStart knows the
// session id, but not which tools Claude loaded. Compare the two advertised lists, never the transcript.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { isDeepStrictEqual: same } = require("node:util");
const { pathToFileURL } = require("node:url");
const digest = text => createHash("sha256").update(text).digest("hex");

// Some callers run the hook without closing stdin. Don't hold up the boot for them.
function sessionInput() {
  return new Promise(resolve => {
    const stdin = process.stdin;
    if (stdin.isTTY) return resolve({});
    let text = "";
    const finish = () => {
      clearTimeout(timer);
      stdin.destroy();
      try { resolve(JSON.parse(text)); } catch { resolve({}); }
    };
    const timer = setTimeout(finish, 500);
    stdin.setEncoding("utf8");
    stdin.on("data", chunk => {
      text += chunk;
      if (text.length > 64 * 1024) finish();
    });
    stdin.once("end", finish);
    stdin.once("error", finish);
  });
}

function read(file, limit) {
  try {
    const info = fs.lstatSync(file);
    return info.isFile() && info.size <= limit ? fs.readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
}

// Only removed names can come from an earlier record. Never repeat earlier descriptions or values.
const removed = (before, after) => Object.keys(before).filter(key => !Object.hasOwn(after, key) && /^[a-z][a-z0-9_]{0,63}$/u.test(key));

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

function earlierList(dir, key) {
  if (!/^[a-f0-9]{64}$/u.test(key)) return null;
  const text = read(path.join(dir, `${key}.json`), 1024 * 1024);
  if (!text || digest(text) !== key) return null;
  try {
    const tools = JSON.parse(text);
    if (!object(tools)) return null;
    for (const tool of Object.values(tools)) {
      if (typeof tool?.description !== "string" || !object(tool.inputSchema?.properties)) return null;
    }
    return tools;
  } catch {
    return null;
  }
}

// A tool can first load on either side of an update. Remember one other list so going back
// compares the two in reverse. A third list makes both comparisons unreliable until a reset.
function comparisonKey(first, current, alternate, replace) {
  if (!first) return null;
  if (current === first) return read(alternate, 64);
  try {
    // Overlapping resumes must not overwrite each other's first observation.
    fs.writeFileSync(alternate, current, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") return null;
  }
  const seen = read(alternate, 64);
  if (seen === current) return first;
  if (seen !== "mixed") replace(alternate, "mixed");
  return null;
}

function summary(label, names) {
  if (!names.length) return "";
  const shown = names.slice(0, 6).join(", ");
  const rest = names.length > 6 ? ` and ${names.length - 6} more` : "";
  return ` ${label}: ${shown}${rest}.`;
}

function changes(before, current, file) {
  const lookup = `Read the current Desk tool descriptions and inputs in \`${file}\` before using a previously loaded tool. Expand the path locally.`;
  if (!before) return `${lookup} Desk has no reliable earlier list for this session.\n\n`;
  const names = [];
  const lines = [];
  for (const [name, tool] of Object.entries(current)) {
    const old = before[name];
    if (same(tool, old)) continue;
    names.push(name);
    if (!old) {
      lines.push(`New tool ${name}: ${JSON.stringify(tool)}`);
      continue;
    }
    const { properties, ...rules } = tool.inputSchema;
    const { properties: earlier, ...oldRules } = old.inputSchema;
    for (const [field, schema] of Object.entries(properties)) {
      if (!same(schema, earlier[field])) lines.push(`${name}.${field} (${rules.required?.includes(field) ? "required" : "optional"}): ${JSON.stringify(schema)}`);
    }
    for (const field of removed(earlier, properties)) lines.push(`Removed input: ${name}.${field}`);
    if (!same(rules, oldRules)) lines.push(`${name} input rules: ${JSON.stringify(rules)}`);
    if (tool.description !== old.description) lines.push(`${name}: ${tool.description}`);
  }
  const gone = removed(before, current);
  if (gone.length) lines.unshift(`Removed tools: ${gone.join(", ")}.`);
  if (!lines.length) return "";
  const notice = `Desk tools changed. Use these updates even if an earlier description differs:\n${lines.join("\n")}\n\n`;
  // Claude shows only a 2 KB preview of a long hook reply. Never split an input schema there.
  if (Buffer.byteLength(notice) <= 1800) return notice;
  const short = `${lookup}${summary("Changed or added", names)}${summary("Removed", gone)}\n\n`;
  return Buffer.byteLength(short) <= 1800 ? short : `${lookup} Desk updated ${names.length} tools and removed ${gone.length}.\n\n`;
}

async function toolUpdates(pluginRoot) {
  if (require("../../mcp/src/factory/headless-flag.cjs").startupChangesNothing(process.env)) return "";
  const { source, session_id: id } = await sessionInput();
  if (!["startup", "resume", "clear", "compact"].includes(source) || typeof id !== "string" || !id.trim()) return "";
  const { resolveDeskStateDir } = await import("../../mcp/src/runtime/last-start.js");
  const { assertNotRealStateUnderTest } = await import("../../mcp/src/runtime/test-state-guard.js");
  const { renameWithRetry } = await import("../../mcp/src/util/rename-retry.js");
  const { FRONT_DOOR_TOOLS } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "runtime", "front-door.js")).href);
  const dir = path.join(resolveDeskStateDir(), "claude-tools");
  assertNotRealStateUnderTest(dir);
  const record = path.join(dir, `${digest(id)}.session`);
  const alternate = `${record}.alternate`;
  const current = Object.fromEntries(FRONT_DOOR_TOOLS.map(({ name, description, inputSchema }) => [name, { description, inputSchema }]));
  const text = JSON.stringify(current, null, 2);
  const key = digest(text);
  const file = path.join(dir, `${key}.json`);
  const previous = read(record, 64);
  const intact = read(file, 1024 * 1024) === text;
  if (previous === key && intact && !fs.existsSync(alternate)) return "";
  // Share one readable copy across sessions. Publish it before pointing any session at it.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  function replace(target, data) {
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    try {
      renameWithRetry(tmp, target);
    } catch (error) {
      fs.unlinkSync(tmp);
      throw error;
    }
  }
  // A resume neither clears Claude's cached tools nor acknowledges that the hook reached the agent.
  // Only startup, clear and compact start a fresh tool context.
  const compare = source === "resume" ? comparisonKey(previous, key, alternate, replace) : null;
  if (!intact) replace(file, text);
  if (source !== "resume") {
    if (previous !== key) replace(record, key);
    fs.rmSync(alternate, { force: true });
    return "";
  }
  // Use a location the agent can expand without printing a private or redacted folder name.
  const env = { HOME: "~", XDG_STATE_HOME: process.env.XDG_STATE_HOME?.trim() ? "$XDG_STATE_HOME" : undefined };
  const location = path.join(resolveDeskStateDir({ env }), "claude-tools", path.basename(file)).split(path.sep).join("/");
  // Compare what the wire carries: JSON omits undefined properties from a descriptor.
  return changes(earlierList(dir, compare), JSON.parse(text), location);
}

module.exports = { toolUpdates };
