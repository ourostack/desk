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
      // Closing the shell's input file frees fd 0 for a child pipe, which aborts Node on Linux.
      if (stdin instanceof fs.ReadStream) stdin.pause();
      else stdin.destroy();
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

// A list's name is the digest of its text, so a file that doesn't match isn't one Desk wrote.
function listText(dir, key) {
  if (!/^[a-f0-9]{64}$/u.test(key)) return "";
  const text = read(path.join(dir, `${key}.json`), 1024 * 1024);
  return digest(text) === key ? text : "";
}

function earlierList(dir, key) {
  const text = listText(dir, key);
  if (!text) return null;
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

function removals(names) {
  if (!names.length) return "";
  return ` Removed: ${names.slice(0, 6).join(", ")}${names.length > 6 ? ` and ${names.length - 6} more` : ""}.`;
}

// Where each tool's entry is in the list's text: `{ task_update: "294-674" }`.
function linesOf(text) {
  const starts = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const name = /^ {2}"([^"]+)": \{$/u.exec(line)?.[1];
    if (name) starts.push([name, index + 1]);
  });
  return Object.fromEntries(starts.map(([name, start], index) => [name, `${start}-${(starts[index + 1]?.[1] ?? lines.length) - 1}`]));
}

function changes(before, text, file) {
  // Compare what the wire carries: JSON omits undefined properties from a descriptor.
  const current = JSON.parse(text);
  const places = linesOf(text);
  // Only Claude's Read tool, by line number: some sessions have no Grep, and one that asks before commands can't run a shell search.
  // hooks/claude-tool-list.cjs lets Read open this file without asking.
  const lookup = `Before using a Desk tool you loaded earlier, Read its lines in \`${file}\`, with \`offset\` and \`limit\`. They hold its current description and the inputs Desk takes, even if the description you have doesn't list them.`;
  const everyTool = `Lines: ${Object.entries(places).map(([name, place]) => `${name} ${place}`).join(", ")}.`;
  if (!before) return `${lookup} Desk has no reliable earlier list for this session. ${everyTool}\n\n`;
  const names = [];
  const lines = [];
  for (const [name, tool] of Object.entries(current)) {
    const old = before[name];
    if (same(tool, old)) continue;
    const added = old ? Object.keys(tool.inputSchema.properties).filter(field => !Object.hasOwn(old.inputSchema.properties, field)) : [];
    names.push(`${name} (lines ${places[name]}${added.length ? `; new inputs: ${added.slice(0, 4).join(", ")}${added.length > 4 ? ` and ${added.length - 4} more` : ""}` : ""})`);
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
  const short = `${lookup}${names.length ? ` Changed or added: ${names.join(", ")}.` : ""}${removals(gone)}\n\n`;
  return Buffer.byteLength(short) <= 1800 ? short : `${lookup} Desk updated ${names.length} tools and removed ${gone.length}. ${everyTool}\n\n`;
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
  return changes(earlierList(dir, compare), current.text, location);
}

// Whether a Read call opens one of the lists above, which Desk wrote and points the agent to.
// Compares the path as text and asks the disk only about Desk's own folder: looking up any other path here could
// contact a machine on the network before the person is asked.
async function opensToolList({ tool_name: tool, tool_input: input }) {
  const file = input?.file_path;
  if (tool !== "Read" || typeof file !== "string" || !path.isAbsolute(file) || file.split(/[\\/]/u).includes("..")) return false;
  const { resolveDeskStateDir } = await import("../../mcp/src/runtime/last-start.js");
  const dir = path.join(resolveDeskStateDir(), "claude-tools");
  const inside = folder => /^([a-f0-9]{64})\.json$/u.exec(path.relative(folder, file))?.[1];
  let key = inside(dir);
  // Claude may give the folder's real path when Desk's own is a link.
  try { key ??= inside(fs.realpathSync.native(dir)); } catch { /* Desk has written no list yet. */ }
  return key !== undefined && listText(dir, key) !== "";
}

module.exports = { sessionInput, toolUpdates, opensToolList };
