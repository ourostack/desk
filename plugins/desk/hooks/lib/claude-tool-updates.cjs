"use strict";

// Claude can keep an earlier tools/list entry even after another ToolSearch. SessionStart knows the
// session id, but not which tools Claude loaded. Compare the two advertised lists, never the transcript.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { isDeepStrictEqual: same } = require("node:util");
const { pathToFileURL } = require("node:url");
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const digest = text => createHash("sha256").update(text).digest("hex");

// Some callers run the hook without closing stdin. Don't hold up the boot for them.
function sessionInput() {
  return new Promise(resolve => {
    const stdin = process.stdin;
    if (stdin.isTTY) return resolve({});
    let text = "";
    const finish = () => {
      clearInterval(timer);
      stdin.destroy();
      try { resolve(JSON.parse(text)); } catch { resolve({}); }
    };
    // Wait 500 ms in short ticks: a hold-up on a busy machine then uses up one tick, not the time to read input that already arrived.
    let ticks = 0;
    const timer = setInterval(() => { if (++ticks === 10) finish(); }, 50);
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
// `loaded` is the list the host shows, `current` the one Desk runs; Agency can run a newer release than it shows.
function comparisonKey(first, loaded, current, alternate, replace) {
  if (!first || !loaded) return null;
  if (loaded !== first) {
    try {
      // Overlapping resumes must not overwrite each other's first observation.
      fs.writeFileSync(alternate, loaded, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") return null;
    }
    if (read(alternate, 64) !== loaded) {
      replace(alternate, "mixed");
      return null;
    }
  }
  const others = [first, read(alternate, 64)].filter(key => key && key !== current);
  return others.length === 1 ? others[0] : null;
}

function summary(label, names) {
  if (!names.length) return "";
  const shown = names.slice(0, 6).join(", ");
  const rest = names.length > 6 ? ` and ${names.length - 6} more` : "";
  return ` ${label}: ${shown}${rest}.`;
}

function changes(before, current, file) {
  // Claude's own file tools, not a shell command: a session that asks before commands could not follow this pointer.
  const lookup = `Before using a Desk tool you loaded earlier, read its current description and inputs in \`${file}\`: Grep that file for the tool's name, such as \`"task_update": \\{\`, then Read it from that line. Its inputs there are the ones Desk takes, even if the description you have doesn't list them.`;
  if (!before) return `${lookup} Desk has no reliable earlier list for this session.\n\n`;
  const names = [];
  const lines = [];
  for (const [name, tool] of Object.entries(current)) {
    const old = before[name];
    if (same(tool, old)) continue;
    const added = old ? Object.keys(tool.inputSchema.properties).filter(field => !Object.hasOwn(old.inputSchema.properties, field)) : [];
    names.push(added.length ? `${name} (new inputs: ${added.slice(0, 4).join(", ")}${added.length > 4 ? ` and ${added.length - 4} more` : ""})` : name);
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

async function advertised(root, dir) {
  const { FRONT_DOOR_TOOLS } = await import(pathToFileURL(path.join(root, "mcp", "src", "runtime", "front-door.js")).href);
  const text = JSON.stringify(Object.fromEntries(FRONT_DOOR_TOOLS.map(({ name, description, inputSchema }) => [name, { description, inputSchema }])), null, 2);
  const key = digest(text);
  const file = path.join(dir, `${key}.json`);
  return { text, key, file, intact: read(file, 1024 * 1024) === text };
}

// The list the host shows, or null when it can't be known: an older release handed over without naming its folder.
async function loadedList(pluginRoot, current, dir) {
  if (process.env.DESK_HOOK_DELEGATED !== "1") return current;
  const root = process.env.DESK_HOOK_LOADED_ROOT;
  if (!root) return null;
  try { return path.resolve(root) === path.resolve(pluginRoot) ? current : await advertised(root, dir); } catch { return null; }
}

// Each release adds a list of about 75 KB. A session whose own list was removed is pointed to the current one.
function dropOldLists(dir, keep) {
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (keep.includes(file)) continue;
    try { if (Date.now() - fs.statSync(file).mtimeMs > KEEP_MS) fs.rmSync(file, { force: true }); } catch { /* Another session may have removed it. */ }
  }
}

async function toolUpdates(pluginRoot, { source, session_id: id }) {
  if (require("../../mcp/src/factory/headless-flag.cjs").startupChangesNothing(process.env)) return "";
  if (!["startup", "resume", "clear", "compact"].includes(source) || typeof id !== "string" || !id.trim()) return "";
  const { resolveDeskStateDir } = await import("../../mcp/src/runtime/last-start.js");
  const { assertNotRealStateUnderTest } = await import("../../mcp/src/runtime/test-state-guard.js");
  const { renameWithRetry } = await import("../../mcp/src/util/rename-retry.js");
  const dir = path.join(resolveDeskStateDir(), "claude-tools");
  assertNotRealStateUnderTest(dir);
  const record = path.join(dir, `${digest(id)}.session`);
  const alternate = `${record}.alternate`;
  const current = await advertised(pluginRoot, dir);
  const loaded = await loadedList(pluginRoot, current, dir);
  const previous = read(record, 64);
  if (previous === current.key && loaded?.key === current.key && current.intact && !fs.existsSync(alternate)) return "";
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
  const compare = source === "resume" ? comparisonKey(previous, loaded?.key, current.key, alternate, replace) : null;
  const lists = [...new Set([current, loaded])].filter(Boolean);
  const missing = lists.filter(list => !list.intact);
  for (const list of missing) replace(list.file, list.text);
  if (missing.length) dropOldLists(dir, [record, alternate, path.join(dir, `${compare}.json`), ...lists.map(list => list.file)]);
  if (source !== "resume") {
    if (!loaded) fs.rmSync(record, { force: true });
    else if (previous !== loaded.key) replace(record, loaded.key);
    fs.rmSync(alternate, { force: true });
    return "";
  }
  // The full path, because Claude's file tools expand no variables. A folder name that looks like a secret stays out, and the agent expands that one itself.
  const { redactCredentialLikeText } = await import("../../mcp/src/util/redact.js");
  const hidden = { HOME: "~", XDG_STATE_HOME: process.env.XDG_STATE_HOME?.trim() ? "$XDG_STATE_HOME" : undefined };
  const folder = redactCredentialLikeText(dir) === dir ? dir : path.join(resolveDeskStateDir({ env: hidden }), "claude-tools");
  const location = path.join(folder, path.basename(current.file)).split(path.sep).join("/");
  // Compare what the wire carries: JSON omits undefined properties from a descriptor.
  return changes(earlierList(dir, compare), JSON.parse(current.text), location);
}

module.exports = { sessionInput, toolUpdates };
