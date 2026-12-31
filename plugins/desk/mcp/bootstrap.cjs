// Desk MCP bootstrap: the first file every host runs, with whatever `node` the host found.
//
// Desk must never depend on which Node a host or shell puts first on PATH. This file finds the best installed Node and runs index.js in it:
// - It lists Node binaries on PATH and under the usual version managers: nvm, fnm, Volta, asdf, mise and Homebrew on macOS and Linux; nvm-windows, fnm, Volta, mise and Program Files on Windows.
// - It keeps the ones that satisfy engines.node in package.json and prefers the newest whose module ABI has a shipped Desk runtime pack (the same support matrix index.js reads), so index.js never has to restart itself. With no packed ABI installed, it takes the newest compatible Node.
// - When the running Node is that choice, index.js runs in this process. Otherwise index.js runs as a child on the same streams, with forwarded signals and its exit code passed through.
// - When no compatible Node exists, this file answers the MCP handshake itself: it lists every Desk tool and answers each call with degraded:node_missing and the install command for this machine.
//
// Desk's browser tools are on the same server; browser-front.cjs starts their process on the first browser call.
//
// It must parse and run on very old Node (8 and later), so it uses ES5 syntax only (var, function, no arrow functions, template literals, destructuring or optional chaining) and only the child_process, fs, os, path and url built-ins.
//
// On Windows, when that search finds nothing, it also reads the registry's current PATH (machine, then user), which a process started before a Node install does not have in its own environment. Every degraded answer puts `fix` before `summary`, so the fix leads.
//
// Known limit: with no `node` executable at all, the host cannot start this file, so Desk cannot answer. The session-start hook command checks for `node` in the host's own shell first and tells the session what to install (hooks/node-missing.sh); Desk's setup and desk_doctor make sure Node is installed.
//
// DESK_NODE_SYSTEM_PREFIX prefixes the fixed Homebrew and system paths on macOS and Linux, so tests can point them at a fixture tree.

"use strict";

var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var DEFAULT_RANGE = ">=22.18.0";
var DEFAULT_PROTOCOL = "2025-06-18";
var PROBE_SCRIPT = "process.stdout.write(process.version + \" \" + process.versions.modules)";
// Node's module ABI for each release line it is known for; a Node from any other line is asked.
var KNOWN_ABIS = { "16": "93", "17": "102", "18": "108", "19": "111", "20": "115", "21": "120", "22": "127", "23": "131", "24": "137", "26": "147" };
// Keep in step with src/tool-names.js; a test checks it.
var TOOL_NAMES = [
  "task_create", "task_update", "task_archive", "task_focus", "task_signoff", "track_create", "track_update", "friction_add", "friction_rollup", "lesson_add", "desk_save", "note",
  "desk_search", "desk_recall", "desk_ready", "desk_context",
  "desk_status", "desk_doctor", "desk_skill",
  "improvement_open", "improvement_next", "improvement_update"
];
var ANSWERING_TOOLS = ["desk_status", "desk_doctor"];
var FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
// All probes of unknown binaries together get about this long, so slow binaries cannot hold up the handshake.
var PROBE_BUDGET_MS = 3000;
// The Node.js LTS line when this release was cut: the one winget's OpenJS.NodeJS.LTS package installs.
var LTS_MAJOR = "24";
// PATH folders that hold version-manager shims. A shim picks a Node from the working directory and may download one, so it is never run; those managers are read from their install folders instead.
var SHIM_DIR = /[\\/](?:\.volta[\\/]bin|Volta[\\/]bin|\.asdf[\\/]shims|mise[\\/]shims)[\\/]?$/i;

// ---- small helpers ----

function either(value, fallback) {
  return value ? value : fallback;
}

// Join path parts under a base, or return an empty string when there is no base.
function under(base) {
  if (!base) return "";
  return path.join.apply(null, [base].concat(Array.prototype.slice.call(arguments, 1)));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return null;
  }
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch (error) {
    return [];
  }
}

function realpath(file) {
  try {
    return fs.realpathSync(file);
  } catch (error) {
    return file;
  }
}

function isExecutableFile(file, windows) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!windows) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (error) {
    return false;
  }
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

// ---- versions and the engines range ----

function parseVersion(text) {
  var match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareVersions(left, right) {
  for (var index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

// The version one step above a partial version given to n parts: 20 gives 21.0.0, 20.1 gives 20.2.0, 20.1.2 gives 20.1.3.
function bump(parts, n) {
  if (n === 1) return [parts[0] + 1, 0, 0];
  if (n === 2) return [parts[0], parts[1] + 1, 0];
  return [parts[0], parts[1], parts[2] + 1];
}

function comparatorOk(version, comparator) {
  var match = /^(>=|<=|>|<|=|\^|~)?v?(.*)$/.exec(comparator);
  var op = either(match[1], "");
  var rest = match[2];
  if (rest === "*" || rest === "x" || rest === "X") return op === "" || op === "=" || op === ">=" || op === "<=";
  rest = rest.replace(/(\.[*xX])+$/, "");
  if (!/^\d+(\.\d+){0,2}$/.test(rest)) return false;
  var given = rest.split(".").map(Number);
  var n = given.length;
  var full = [given[0], either(given[1], 0), either(given[2], 0)];
  var order = compareVersions(version, full);
  if (op === ">=") return order >= 0;
  if (op === "<") return order < 0;
  if (op === ">") return n === 3 ? order > 0 : compareVersions(version, bump(full, n)) >= 0;
  if (op === "<=") return n === 3 ? order <= 0 : compareVersions(version, bump(full, n)) < 0;
  var upper;
  if (op === "~") {
    upper = bump(full, n === 1 ? 1 : 2);
  } else if (op === "^") {
    upper = full[0] > 0 || n === 1 ? bump(full, 1) : (full[1] > 0 || n === 2 ? bump(full, 2) : bump(full, 3));
  } else if (n === 3) {
    return order === 0;
  } else {
    upper = bump(full, n);
  }
  return order >= 0 && compareVersions(version, upper) < 0;
}

// npm semver for plain majors, minors and patches: comparators joined by spaces, alternatives joined by ||.
function satisfies(versionText, range) {
  var version = parseVersion(versionText);
  if (version === null) return false;
  var alternatives = String(range).replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split("||");
  return alternatives.some(function (alternative) {
    return alternative.trim().split(/\s+/).every(function (comparator) {
      return comparator === "" || comparatorOk(version, comparator);
    });
  });
}

// ---- package metadata: the engines range and the ABIs Desk ships runtime packs for ----

function readPackage(mcpRoot) {
  var pkg = either(readJson(path.join(mcpRoot, "package.json")), {});
  var engines = either(pkg.engines, {});
  return {
    range: typeof engines.node === "string" ? engines.node : DEFAULT_RANGE,
    version: typeof pkg.version === "string" ? pkg.version : null
  };
}

// The same support matrix index.js inspects: artifacts/runtime-deps/<version>/support-matrix.json.
function packAbis(mcpRoot, version, platform, arch) {
  if (!version) return [];
  var matrix = readJson(path.join(mcpRoot, "artifacts", "runtime-deps", version, "support-matrix.json"));
  if (!matrix || !Array.isArray(matrix.targets)) return [];
  var abis = [];
  matrix.targets.forEach(function (target) {
    if (!target) return;
    if (target.platform === "any" && target.arch === "any" && String(target.node_abi) === "any") {
      if (abis.indexOf("any") === -1) abis.push("any");
      return;
    }
    if (target.platform !== platform || target.arch !== arch) return;
    var abi = String(target.node_abi);
    if (abis.indexOf(abi) === -1) abis.push(abi);
  });
  return abis;
}

// ---- discovery ----

// Every installed Node binary, PATH first so a tie keeps the host's own choice.
function candidatePaths(options) {
  var env = options.env;
  var home = options.homeDir;
  var windows = options.platform === "win32";
  var exe = windows ? "node.exe" : "node";
  var found = [];

  function add(file) {
    if (found.indexOf(file) === -1 && isExecutableFile(file, windows)) found.push(file);
  }
  // Every <root>/<middle...>/<version>/<tail...>, for each version folder.
  function eachVersion(root, middle, tail) {
    if (!root) return;
    var dir = path.join.apply(null, [root].concat(middle));
    listDir(dir).forEach(function (entry) {
      add(path.join.apply(null, [dir, entry].concat(tail)));
    });
  }

  either(env.PATH, "").split(windows ? ";" : ":").forEach(function (dir) {
    if (!dir || SHIM_DIR.test(dir)) return;
    var file = path.join(dir, exe);
    // Volta links its shims to a binary named volta-shim.
    if (path.basename(realpath(file)).toLowerCase() !== exe) return;
    add(file);
  });

  if (windows) {
    var appData = env.APPDATA;
    var localAppData = env.LOCALAPPDATA;
    eachVersion(env.NVM_HOME, [], [exe]);
    eachVersion(under(appData, "nvm"), [], [exe]);
    if (env.NVM_SYMLINK) add(path.join(env.NVM_SYMLINK, exe));
    [env.FNM_DIR, under(appData, "fnm"), under(localAppData, "fnm")].forEach(function (root) {
      eachVersion(root, ["node-versions"], ["installation", exe]);
    });
    eachVersion(under(localAppData, "fnm_multishells"), [], [exe]);
    eachVersion(either(env.VOLTA_HOME, under(localAppData, "Volta")), ["tools", "image", "node"], [exe]);
    eachVersion(either(env.MISE_DATA_DIR, under(localAppData, "mise")), ["installs", "node"], [exe]);
    add(path.join(either(env.ProgramFiles, "C:\\Program Files"), "nodejs", exe));
    add(path.join(either(env["ProgramFiles(x86)"], "C:\\Program Files (x86)"), "nodejs", exe));
    either(options.extraDirs, []).forEach(function (dir) {
      add(path.join(dir, exe));
    });
    return found;
  }

  var dataHome = either(env.XDG_DATA_HOME, under(home, ".local", "share"));
  eachVersion(either(env.NVM_DIR, under(home, ".nvm")), ["versions", "node"], ["bin", exe]);
  [env.FNM_DIR, under(dataHome, "fnm"), under(home, "Library", "Application Support", "fnm"), under(home, ".fnm")].forEach(function (root) {
    eachVersion(root, ["node-versions"], ["installation", "bin", exe]);
  });
  eachVersion(either(env.VOLTA_HOME, under(home, ".volta")), ["tools", "image", "node"], ["bin", exe]);
  eachVersion(either(env.ASDF_DATA_DIR, under(home, ".asdf")), ["installs", "nodejs"], ["bin", exe]);
  eachVersion(either(env.MISE_DATA_DIR, under(dataHome, "mise")), ["installs", "node"], ["bin", exe]);
  var prefix = options.systemPrefix;
  add(prefix + "/opt/homebrew/bin/node");
  add(prefix + "/usr/local/bin/node");
  [prefix + "/opt/homebrew/opt", prefix + "/usr/local/opt"].forEach(function (formulae) {
    listDir(formulae).forEach(function (formula) {
      if (/^node(@\d+)?$/.test(formula)) add(path.join(formulae, formula, "bin", exe));
    });
  });
  add(prefix + "/usr/bin/node");
  return found;
}

// The Windows registry's current PATH, which a process started before a Node install (a Hub or service tree that predates it) never sees in its own environment: the machine PATH, then the user PATH, with %NAME% references expanded.
var REGISTRY_PATH_KEYS = [
  "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
  "HKCU\\Environment"
];

function expandWindowsVariables(text, env) {
  var names = {};
  Object.keys(env).forEach(function (name) {
    names[name.toLowerCase()] = env[name];
  });
  return text.replace(/%([^%]+)%/g, function (whole, name) {
    var value = names[name.toLowerCase()];
    return typeof value === "string" ? value : whole;
  });
}

// The folders of a `reg query <key> /v Path` answer; [] when the value is missing or the output is not what reg prints.
function parseRegistryPath(output, env) {
  var match = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/im.exec(output);
  if (match === null) return [];
  return expandWindowsVariables(match[1], env).split(";").filter(function (dir) {
    return dir !== "" && dir.indexOf("%") === -1;
  });
}

function registryPathDirs(env, timeoutMs, spawnSync) {
  var reg = path.join(either(env.SystemRoot, either(env.windir, "C:\\Windows")), "System32", "reg.exe");
  var dirs = [];
  REGISTRY_PATH_KEYS.forEach(function (key) {
    var result = either(spawnSync, childProcess.spawnSync)(reg, ["query", key, "/v", "Path"], { encoding: "utf8", timeout: timeoutMs, windowsHide: true });
    if (result.status !== 0) return;
    parseRegistryPath(result.stdout, env).forEach(function (dir) {
      if (dirs.indexOf(dir) === -1) dirs.push(dir);
    });
  });
  return dirs;
}

// A version manager keeps each install in a folder named after its version; read the last such folder in the real path.
function versionFromPath(file) {
  var pattern = /[\\/]v?(\d+\.\d+\.\d+)(?=[\\/])/g;
  var version = null;
  var match = pattern.exec(file);
  while (match !== null) {
    version = match[1];
    match = pattern.exec(file);
  }
  return version;
}

// Ask a binary for its version and module ABI; null when it does not run or answers oddly.
function probeNode(file, env, timeoutMs) {
  var result = childProcess.spawnSync(file, ["-e", PROBE_SCRIPT], { encoding: "utf8", env: env, timeout: timeoutMs, windowsHide: true });
  if (result.status !== 0) return null;
  var match = /^v(\d+\.\d+\.\d+)\S*\s+(\d+)$/.exec(result.stdout.trim());
  return match ? { version: match[1], abi: match[2] } : null;
}

function selectFrom(options) {
  var pkg = readPackage(options.mcpRoot);
  var abis = packAbis(options.mcpRoot, pkg.version, options.platform, options.arch);
  var now = either(options.now, Date.now);
  // A hook that selects a Node for its own background child passes a smaller budget, since a probe blocks the hook.
  var deadline = now() + either(options.probeBudgetMs, PROBE_BUDGET_MS);
  var runProbe = either(options.probe, function (file, timeoutMs) {
    return probeNode(file, options.env, timeoutMs);
  });
  // Probes share one time budget; once it is spent, unknown binaries are skipped.
  function probe(file) {
    var remaining = deadline - now();
    return remaining > 0 ? runProbe(file, remaining) : null;
  }
  var current = options.current;
  var seen = {};
  var candidates = [{
    path: current.path,
    version: String(current.version).replace(/^v/, ""),
    abi: String(current.abi),
    current: true,
    order: 0
  }];
  seen[realpath(current.path)] = true;

  candidatePaths(options).forEach(function (file) {
    // PATH entries can be relative to the worktree the proxy is about to leave.
    file = path.resolve(file);
    var real = realpath(file);
    if (seen[real]) return;
    seen[real] = true;
    var version = versionFromPath(real);
    var abi = version === null ? null : either(KNOWN_ABIS[version.split(".")[0]], null);
    if (abi === null) {
      var probed = probe(file);
      if (probed === null) return;
      version = probed.version;
      abi = probed.abi;
    }
    candidates.push({ path: file, version: version, abi: abi, current: false, order: candidates.length });
  });

  var compatible = candidates.filter(function (candidate) {
    return satisfies(candidate.version, pkg.range);
  });
  function newestFirst(left, right) {
    return compareVersions(parseVersion(right.version), parseVersion(left.version)) || left.order - right.order;
  }
  function packed(candidate) {
    return abis.indexOf("any") !== -1 || abis.indexOf(candidate.abi) !== -1;
  }
  var ordered = compatible.filter(packed).sort(newestFirst).concat(compatible.filter(function (candidate) {
    return !packed(candidate);
  }).sort(newestFirst));

  for (var index = 0; index < ordered.length; index += 1) {
    var candidate = ordered[index];
    // A version read from a folder name is trusted only once the binary actually runs, unless the probe budget is spent; a Node that then fails to start is served as node_spawn_failed.
    if (candidate.current || deadline - now() <= 0 || probe(candidate.path) !== null) {
      return { node: candidate, range: pkg.range, packAbis: abis };
    }
  }
  return { node: null, range: pkg.range, packAbis: abis };
}

// The search above covers PATH and the usual install folders. On Windows, a process that predates a Node install has a PATH without it, so when that search finds no usable Node the registry's current PATH is read and searched too. `options.registryPath` (a function from env to folders) is a test seam.
function selectNode(options) {
  var selection = selectFrom(options);
  if (selection.node !== null || options.platform !== "win32") return selection;
  var read = either(options.registryPath, registryPathDirs);
  var known = either(options.env.PATH, "").toLowerCase().split(";");
  var dirs = read(options.env, 2000).filter(function (dir) {
    return known.indexOf(dir.toLowerCase()) === -1;
  });
  if (dirs.length === 0) return selection;
  var widened = {};
  Object.keys(options).forEach(function (name) {
    widened[name] = options[name];
  });
  widened.extraDirs = dirs;
  return selectFrom(widened);
}

// ---- the degraded responder ----

// Whether an executable is on a macOS or Linux PATH.
function onPosixPath(name, env) {
  return either(env.PATH, "").split(":").some(function (dir) {
    return dir !== "" && isExecutableFile(path.join(dir, name), false);
  });
}

// The newest Node major whose ABI has a runtime pack for this platform, or null when none is known.
function packedMajor(abis) {
  var best = null;
  Object.keys(KNOWN_ABIS).forEach(function (major) {
    if (abis.indexOf(KNOWN_ABIS[major]) !== -1 && (best === null || Number(major) > Number(best))) best = major;
  });
  return best;
}

// The exact command that installs a Node Desk ships a runtime pack for. Windows commands are single commands, safe in Windows PowerShell 5.1; the bootstrap finds the new install by itself, so no `nvm use` is needed.
function installCommand(options) {
  var env = options.env;
  var major = options.major;
  if (options.platform === "win32") {
    if (env.NVM_HOME) return "nvm install " + either(major, "lts");
    var winget = major === null || major === LTS_MAJOR ? "OpenJS.NodeJS.LTS" : "OpenJS.NodeJS." + major;
    return "winget install --id " + winget + " --exact --accept-source-agreements --accept-package-agreements";
  }
  var nvmVersion = either(major, "--lts");
  var scripts = [];
  if (env.NVM_DIR) scripts.push(path.posix.join(env.NVM_DIR, "nvm.sh"));
  if (options.homeDir) scripts.push(path.posix.join(options.homeDir, ".nvm", "nvm.sh"));
  for (var index = 0; index < scripts.length; index += 1) {
    if (scripts[index] && isExecutableFile(scripts[index], true)) return ". \"" + scripts[index] + "\" && nvm install " + nvmVersion;
  }
  if (onPosixPath("brew", env)) return major === null ? "brew install node" : "brew install node@" + major;
  return "curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash && . \"$HOME/.nvm/nvm.sh\" && nvm install " + nvmVersion;
}

function reconnectFix(action) {
  return action + ", then reconnect the Desk MCP server (in Claude Code run /mcp and reconnect desk; otherwise start a new session).";
}

function degraded(code, summary, fix, extra) {
  var payload = { status: "degraded", state: "degraded:" + code, code: code, fix: fix, summary: summary };
  Object.keys(extra).forEach(function (key) {
    payload[key] = extra[key];
  });
  return payload;
}

function respond(stdout, id, body) {
  var message = { jsonrpc: "2.0", id: id };
  Object.keys(body).forEach(function (key) {
    message[key] = body[key];
  });
  stdout.write(JSON.stringify(message) + "\n");
}

function answer(stdout, payload, line) {
  var text = line.trim();
  if (text === "") return;
  var message;
  try {
    message = JSON.parse(text);
  } catch (error) {
    respond(stdout, null, { error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    respond(stdout, null, { error: { code: -32600, message: "Invalid Request" } });
    return;
  }
  if (message.id === undefined) return;
  var params = either(message.params, {});
  if (message.method === "initialize") {
    respond(stdout, message.id, { result: {
      protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL,
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "desk-mcp-bootstrap", version: "0.0.0" },
      instructions: payload.summary + " " + payload.fix
    } });
  } else if (message.method === "ping") {
    respond(stdout, message.id, { result: {} });
  } else if (message.method === "tools/list") {
    respond(stdout, message.id, { result: { tools: TOOL_NAMES.map(function (name) {
      return {
        name: name,
        description: "Unavailable until Desk can start. Call desk_status for the reason and the fix.",
        // Deliberately permissive: every call here answers with the reason and the fix, so a host must never refuse one over its arguments.
        inputSchema: { type: "object", properties: {}, additionalProperties: true }
      };
    }) } });
  } else if (message.method === "tools/call") {
    respond(stdout, message.id, { result: {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      isError: ANSWERING_TOOLS.indexOf(params.name) === -1
    } });
  } else {
    respond(stdout, message.id, { error: { code: -32601, message: "Method not found: " + message.method } });
  }
}

// Line-delimited JSON-RPC on stdio, answering every call with one degraded payload; resolves when stdin closes.
function serveDegraded(options) {
  var stdin = options.stdin;
  return new Promise(function (resolve) {
    var buffered = "";
    function onData(chunk) {
      buffered += chunk;
      var newline = buffered.indexOf("\n");
      while (newline !== -1) {
        answer(options.stdout, options.payload, buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
      }
    }
    function finish() {
      answer(options.stdout, options.payload, buffered);
      buffered = "";
      stdin.removeListener("data", onData);
      stdin.removeListener("end", finish);
      stdin.removeListener("error", finish);
      resolve();
    }
    either(options.initialLines, []).forEach(function (line) {
      answer(options.stdout, options.payload, line);
    });
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.on("end", finish);
    stdin.on("error", finish);
    if (stdin.resume) stdin.resume();
  });
}

// ---- the newest installed Desk ----

// A host installs one copy of Desk per session, as <sessions>/<session>/<root-N>/desk, and keeps a session's server for days. When the idle proxy has to start a new server it can start the newest installed copy's index.js instead of the copy it was launched from, so every idle session moves to the current Desk on its next message.
// A copy is chosen only when it is newer, is the same Desk (plugin name and repository), declares the same mcp/package.json `toolProtocol` (the tools the host already listed all still exist with the same inputs; bump it in the same change that removes or breaks a tool), and its engines and runtime pack accept this Node. Anything else, or any read that fails, keeps the copy the proxy was started from.
// options: { mcpRoot, current: { version, abi }, platform, arch, scanRoot (the folder of session folders; default: the one this copy sits in, when it sits in that layout), own (what readOwn returned when this process started) }
// A copy that sits in a folder named for its version (the Claude Code plugin cache: <plugin>/<version>) also looks at its sibling version folders.
// When this copy's own folder has been removed (a host pruned the version a live session runs from), `own` stands in for its manifests and any installed copy of the same Desk that fits this Node is chosen, newest first.
// Returns { indexFile, pluginRoot, version } of the copy to run, or null to keep this one.
function readOwn(mcpRoot, platform, arch) {
  var plugin = readJson(path.join(path.dirname(mcpRoot), "plugin.json"));
  var pkg = readJson(path.join(mcpRoot, "package.json"));
  if (!plugin || !pkg) return null;
  return { plugin: plugin, package: pkg, abis: packAbis(mcpRoot, pkg.version, platform, arch) };
}

var VERSION_FOLDER = /^\d+\.\d+\.\d+/;

function newestDesk(options) {
  var mcpRoot = options.mcpRoot;
  var live = readOwn(mcpRoot, options.platform, options.arch);
  var own = live || options.own || null;
  if (!own) return null;
  var ownPlugin = own.plugin;
  var ownPackage = own.package;
  var ownVersion = parseVersion(ownPlugin.version);
  var protocol = ownPackage.toolProtocol;
  if (!ownVersion || typeof protocol !== "number") return null;
  var ownRoot = path.resolve(mcpRoot, "..");
  var folders = [];
  var scanRoot = options.scanRoot;
  if (!scanRoot) {
    var layout = path.resolve(mcpRoot, "..", "..", "..", "..");
    var shape = /^root-\d+$/.test(path.basename(path.resolve(mcpRoot, "..", ".."))) && path.basename(layout) === "sessions";
    if (shape) scanRoot = layout;
    else if (VERSION_FOLDER.test(path.basename(ownRoot))) {
      listDir(path.dirname(ownRoot)).forEach(function (name) {
        if (VERSION_FOLDER.test(name)) folders.push(path.join(path.dirname(ownRoot), name));
      });
    } else return null;
  }
  if (scanRoot) {
    var sessions;
    try {
      sessions = fs.readdirSync(scanRoot);
    } catch (error) {
      return null;
    }
    sessions.forEach(function (session) {
      var roots;
      try {
        roots = fs.readdirSync(path.join(scanRoot, session));
      } catch (error) {
        return;
      }
      roots.forEach(function (root) {
        if (/^root-\d+$/.test(root)) folders.push(path.join(scanRoot, session, root, "desk"));
      });
    });
  }
  var ownAbis = own.abis;
  var best = null;
  var bestVersion = live ? ownVersion : null;
  folders.forEach(function (pluginRoot) {
    if (options.skipRoots && options.skipRoots[pluginRoot]) return;
    var plugin = readJson(path.join(pluginRoot, "plugin.json"));
    if (!plugin || plugin.name !== ownPlugin.name || plugin.repository !== ownPlugin.repository) return;
    var version = parseVersion(plugin.version);
    if (!version || (bestVersion !== null && compareVersions(version, bestVersion) <= 0)) return;
    var candidateMcp = path.join(pluginRoot, "mcp");
    var pkg = readJson(path.join(candidateMcp, "package.json"));
    if (!pkg || pkg.toolProtocol !== protocol || !fs.existsSync(path.join(candidateMcp, "index.js"))) return;
    var engines = either(pkg.engines, {});
    if (typeof engines.node === "string" && !satisfies(options.current.version, engines.node)) return;
    var abis = packAbis(candidateMcp, pkg.version, options.platform, options.arch);
    // A copy that ships a runtime pack must ship one for this Node's ABI when this copy does.
    var ownPacked = ownAbis.indexOf("any") !== -1 || ownAbis.indexOf(String(options.current.abi)) !== -1;
    var candidatePacked = abis.indexOf("any") !== -1 || abis.indexOf(String(options.current.abi)) !== -1;
    if (ownPacked && !candidatePacked) return;
    best = { indexFile: path.join(candidateMcp, "index.js"), pluginRoot: pluginRoot, version: plugin.version };
    bestVersion = version;
  });
  return best;
}

// ---- running index.js ----

// Load index.js (an ES module) in this process and start it through its own entrypoint guard, which serves diagnostic mode on any startup exception. The import is built at run time so that very old Node can still parse this file.
// `streams` ({ input, output }) stand in for this process's stdin and stdout.
function importIndex(indexFile, args, streams) {
  var load = new Function("specifier", "return import(specifier)");
  return load(require("url").pathToFileURL(indexFile).href).then(function (index) {
    return index.runIfEntrypoint({
      argv: [process.execPath, indexFile],
      // Keep the entrypoint guard's options (crash handlers, exit on stdin close): Desk runs in this process exactly as if index.js were the entry point.
      launch: function (options) {
        return index.main(Object.assign({}, options, { argv: args }, streams));
      },
      startDiagnostic: function (options) {
        return index.startStartupExceptionDiagnostic(Object.assign({}, options, streams));
      }
    });
  });
}

// How long a piped child's last output gets after the child ends. Chosen 2026-12-31 for #4460; a pipe is normally empty within milliseconds.
var LAST_OUTPUT_MS = 1000;

// With `input` and `output`, the child's stdin and stdout go through them; otherwise it inherits this process's.
function reexec(options) {
  return new Promise(function (resolve) {
    var child;
    try {
      child = options.spawn(options.node, [options.indexFile].concat(options.args), { stdio: options.input ? ["pipe", "pipe", "inherit"] : "inherit", env: options.env, cwd: options.cwd, windowsHide: true });
    } catch (error) {
      resolve(options.onSpawnError(error));
      return;
    }
    // A child that could not start leaves the input to the responder.
    if (options.input && child.pid !== undefined) {
      // A write to a child that just ended; its exit ends this process.
      child.stdin.on("error", function () {});
      options.input.pipe(child.stdin);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", function (chunk) {
        options.output.write(chunk);
      });
    }
    var handlers = {};
    FORWARDED_SIGNALS.forEach(function (signal) {
      handlers[signal] = function () {
        child.kill(signal);
      };
      options.signals.on(signal, handlers[signal]);
    });
    function detach() {
      FORWARDED_SIGNALS.forEach(function (signal) {
        options.signals.removeListener(signal, handlers[signal]);
      });
    }
    child.on("error", function (error) {
      // A running child can also emit error, for example when kill() fails; only a child that never started is replaced by the responder.
      if (child.pid !== undefined) {
        options.stderr.write("[desk-mcp] bootstrap: " + describeError(error) + "\n");
        return;
      }
      detach();
      resolve(options.onSpawnError(error));
    });
    var left = false;
    function leave(code, signal) {
      if (left) return;
      left = true;
      detach();
      if (signal) options.kill(process.pid, signal);
      else options.exit(code);
      resolve();
    }
    child.on("exit", function (code, signal) {
      if (!options.input) {
        leave(code, signal);
        return;
      }
      // "close" comes after the last of a piped child's output, unless something the child started still holds that output open. The host then gets what is still queued here.
      var timer = setTimeout(function () {
        leave(code, signal);
      }, LAST_OUTPUT_MS);
      child.on("close", function () {
        options.output.write("", function () {
          clearTimeout(timer);
          leave(code, signal);
        });
      });
    });
  });
}

function bootstrapFailed(serve, stderr, what, error, initialLines) {
  var message = describeError(error);
  stderr.write("[desk-mcp] bootstrap: " + what + ": " + message + "\n");
  return serve(degraded(
    "bootstrap_failed",
    "Desk " + what + ": " + message,
    reconnectFix("Refresh or reinstall the Desk plugin from its trusted source"),
    {}
  ), initialLines);
}

// The versions src/package-metadata.js accepts.
var VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?(?:\+[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

// What the proxy tells the host before any server is up: Desk's version, as index.js finds it, and the tool list in desk-catalog.json. Null, which leaves both answers to the server, for a hosted Desk, whose handshake carries instructions index.js builds, and when the list cannot be read.
function frontAnswers(env, mcpRoot) {
  if (either(env.DESK_HOSTED, "0") !== "0") return null;
  var catalog = readJson(path.join(mcpRoot, "desk-catalog.json"));
  if (!catalog || !Array.isArray(catalog.tools)) return null;
  var plugin = readJson(path.join(path.resolve(either(env.DESK_PLUGIN_ROOT, path.dirname(mcpRoot))), "plugin.json"));
  return { version: plugin && VERSION_PATTERN.test(plugin.version) ? plugin.version : "0.0.0", tools: catalog.tools };
}

// The host's streams with Desk's browser tools on them (browser-front.cjs). A hosted Desk runs away from the person's machine and has no browser to offer, and a copy without its tool list keeps the plain streams.
function withBrowser(o, stderr, plain) {
  var env = either(o.env, process.env);
  var mcpRoot = either(o.mcpRoot, __dirname);
  var catalog = readJson(path.join(mcpRoot, "web-catalog.json"));
  if (either(env.DESK_HOSTED, "0") !== "0" || !catalog || !Array.isArray(catalog.tools)) return plain;
  var platform = either(o.platform, process.platform);
  var arch = either(o.arch, process.arch);
  var current = either(o.current, { path: process.execPath, version: process.version, abi: process.versions.modules });
  // Read now: a host can remove this copy or its working folder while the chat is open.
  var own = readOwn(mcpRoot, platform, arch);
  var cwd = null;
  try {
    cwd = process.cwd();
  } catch (error) { /* the folder is already gone */ }
  var front = require("./browser-front.cjs");
  var made = front.browserFront({
    stdin: plain.input,
    stdout: plain.output,
    stderr: stderr,
    tools: catalog.tools,
    available: function () {
      return made.node !== null;
    },
    launch: function () {
      var root = mcpRoot;
      if (!fs.existsSync(path.join(mcpRoot, "web.cjs"))) {
        var newest = newestDesk({ mcpRoot: mcpRoot, current: current, platform: platform, arch: arch, scanRoot: o.scanRoot, own: own });
        if (newest !== null) root = path.join(newest.pluginRoot, "mcp");
      }
      var command = front.browserLaunch({ mcpRoot: root, node: made.node, cwd: cwd, env: env });
      return either(o.spawn, childProcess.spawn)(command.command, command.args, command.options);
    }
  });
  // The Node for the browser process; start() changes it when this one is too old, to null when it finds no other.
  made.node = current.path;
  return made;
}

function start(o, stderr, serve, host) {
  var env = either(o.env, process.env);
  var platform = either(o.platform, process.platform);
  var homeDir = o.homeDir !== undefined ? o.homeDir : either(either(env.HOME, env.USERPROFILE), os.homedir());
  var mcpRoot = either(o.mcpRoot, __dirname);
  var indexFile = path.join(mcpRoot, "index.js");
  var args = either(o.args, process.argv.slice(2));
  var current = either(o.current, { path: process.execPath, version: process.version, abi: process.versions.modules });
  var arch = either(o.arch, process.arch);
  function select() {
    return selectNode({
      env: env,
      platform: platform,
      arch: arch,
      homeDir: homeDir,
      mcpRoot: mcpRoot,
      current: current,
      systemPrefix: o.systemPrefix !== undefined ? o.systemPrefix : either(env.DESK_NODE_SYSTEM_PREFIX, ""),
      probe: o.probe,
      now: o.now,
      registryPath: o.registryPath
    });
  }
  var idle = require("./idle-proxy.cjs");
  var idleMs = idle.idleMs(env);
  // The selection can run other Nodes to read their versions, which takes many seconds on a busy machine. When this Node would do, the search always ends with some Node, so the host is answered first and the search waits. Otherwise the search comes first, because its result can be the "install Node" answer.
  var front = idleMs > 0 && o.importIndex === undefined && satisfies(current.version, readPackage(mcpRoot).range) ? frontAnswers(env, mcpRoot) : null;
  var selection = front === null ? select() : null;
  if (selection !== null && !satisfies(current.version, selection.range)) host.node = selection.node && selection.node.path;

  if (selection !== null && selection.node === null) {
    var major = packedMajor(selection.packAbis);
    stderr.write("[desk-mcp] bootstrap: no Node satisfies " + selection.range + " (this one is " + current.version + "); serving degraded:node_missing\n");
    return serve(degraded(
      "node_missing",
      "Desk needs Node.js " + selection.range + (major === null ? "" : ", ideally Node " + major + ", which Desk ships a runtime pack for on this platform,") + " and found none on PATH" + (platform === "win32" ? ", under the usual version managers or on the Windows registry's PATH" : " or under the usual version managers") + ", so every Desk tool is unavailable until one is installed.",
      reconnectFix("Run `" + installCommand({ platform: platform, env: env, homeDir: homeDir, major: major }) + "` in a shell"),
      { required_node: selection.range, recommended_node_major: major, running_node: current.version }
    ));
  }

  function onSpawnError(error, initialLines) {
    var message = describeError(error);
    stderr.write("[desk-mcp] bootstrap: could not start Node " + selection.node.path + ": " + message + "\n");
    return serve(degraded(
      "node_spawn_failed",
      "Desk found Node " + selection.node.version + " at " + selection.node.path + " but could not start it: " + message,
      reconnectFix("Check that this Node runs, or reinstall it"),
      {}
    ), initialLines);
  }

  // A host keeps one server per session for days, so this process stays small: it starts the real server on demand under the selected Node and ends it when idle (idle-proxy.cjs). An injected importIndex (for the current Node) or DESK_MCP_IDLE_MS=0 runs index.js directly instead.
  var proxy = front !== null || idleMs > 0 && (!selection.node.current || o.importIndex === undefined);
  // A host can delete its worktree while the proxy sleeps. Keep the launch path for admission, but don't pin the directory or let a later child inherit a deleted cwd.
  var launchCwd = process.cwd();
  function leaveLaunchFolder() {
    if (o.chdir) o.chdir(path.parse(launchCwd).root);
  }
  // With a search still to come, the proxy leaves the folder after it: PATH entries can be relative to it.
  if (front === null && (proxy || !selection.node.current)) leaveLaunchFolder();
  if (proxy) {
    return new Promise(function (resolve) {
      // Read while this copy's folder is still there: a host may remove it later, and the copy that replaces it must be the same Desk.
      var ownCopy = readOwn(mcpRoot, platform, arch);
      var chosen = null;
      function chooseNode() {
        if (selection === null) {
          selection = select();
          leaveLaunchFolder();
        }
        chosen = selection.node;
        return { node: chosen.path, fallbackNode: !chosen.current && satisfies(current.version, selection.range) ? current.path : null };
      }
      // A search that threw has chosen nothing.
      function ownNodeFailed() {
        return chosen === null || chosen.current;
      }
      var proxied = idle.runIdleProxy({
        front: front,
        chooseNode: chooseNode,
        indexFile: indexFile,
        chooseIndex: function (skipRoots, usingFallbackNode) {
          var target = usingFallbackNode ? current : chosen;
          return newestDesk({ mcpRoot: mcpRoot, current: target, platform: platform, arch: arch, scanRoot: o.scanRoot, own: ownCopy, skipRoots: skipRoots });
        },
        exists: fs.existsSync,
        args: args,
        env: Object.assign({}, env, { DESK_MCP_LAUNCH_CWD: launchCwd }),
        idleMs: idleMs,
        spawn: o.spawn,
        stdin: host.input,
        stdout: host.output,
        stderr: stderr,
        exit: o.exit,
        signals: o.signals,
        kill: o.kill,
        now: o.now,
        setTimer: o.setTimer,
        clearTimer: o.clearTimer,
        onSpawnError: function (error, initialLines) {
          resolve(ownNodeFailed() ? bootstrapFailed(serve, stderr, "could not start index.js", error, initialLines) : onSpawnError(error, initialLines));
        },
        onStartupFailure: function (reason, initialLines) {
          resolve(bootstrapFailed(serve, stderr, "could not complete the MCP handshake", reason, initialLines));
        }
      });
      if (proxied.error !== null) {
        resolve(ownNodeFailed() ? bootstrapFailed(serve, stderr, "could not start index.js", proxied.error) : onSpawnError(proxied.error));
      }
    });
  }

  if (selection.node.current) {
    return Promise.resolve().then(function () {
      return either(o.importIndex, importIndex)(indexFile, args, host);
    }).catch(function (error) {
      return bootstrapFailed(serve, stderr, "could not start index.js", error);
    });
  }

  return reexec({
    node: selection.node.path,
    indexFile: indexFile,
    args: args,
    env: env,
    cwd: launchCwd,
    input: host.input,
    output: host.output,
    stderr: stderr,
    spawn: either(o.spawn, childProcess.spawn),
    signals: either(o.signals, process),
    exit: either(o.exit, process.exit),
    kill: either(o.kill, process.kill),
    onSpawnError: onSpawnError
  });
}

// Degrade, never die: anything that throws while the bootstrap picks or starts a Node is served as degraded:bootstrap_failed, so the host's handshake still completes.
function run(options) {
  var o = either(options, { chdir: process.chdir });
  var stderr = either(o.stderr, process.stderr);
  var host = { input: either(o.stdin, process.stdin), output: either(o.stdout, process.stdout) };
  function serve(payload, initialLines) {
    return serveDegraded({ stdin: host.input, stdout: host.output, payload: payload, initialLines: initialLines });
  }
  try {
    host = withBrowser(o, stderr, host);
    return start(o, stderr, serve, host);
  } catch (error) {
    return bootstrapFailed(serve, stderr, "bootstrap failed before it could start Desk", error);
  }
}

module.exports = {
  PROBE_BUDGET_MS: PROBE_BUDGET_MS,
  TOOL_NAMES: TOOL_NAMES,
  candidatePaths: candidatePaths,
  importIndex: importIndex,
  newestDesk: newestDesk,
  readOwn: readOwn,
  installCommand: installCommand,
  packedMajor: packedMajor,
  packAbis: packAbis,
  probeNode: probeNode,
  readPackage: readPackage,
  reexec: reexec,
  run: run,
  satisfies: satisfies,
  parseRegistryPath: parseRegistryPath,
  registryPathDirs: registryPathDirs,
  selectNode: selectNode,
  serveDegraded: serveDegraded,
  versionFromPath: versionFromPath
};

// Started directly by a host (the Copilot config). The Claude config requires this file and calls run() itself. Spawned tests cover this line; the in-process coverage run cannot be the main module.
/* istanbul ignore next */
if (require.main === module) {
  run().catch(function (error) {
    process.stderr.write("[desk-mcp] bootstrap: " + describeError(error) + "\n");
    process.exitCode = 1;
  });
}
