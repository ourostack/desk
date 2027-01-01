// Counts how this computer's Desk calls end, and files one public issue when many of them get no answer (#4647).
//
// idle-proxy.cjs feeds it: the proxy sees every call and lives on when the Desk server is starting, stuck or gone, so nothing here needs a
// working Desk tool or an agent that reports anything. Each call leaves one line in Desk's state folder, shared by every session on the
// computer. A call that fails adds up the last hours, and a bad enough count starts the detached filer (scripts/file-desk-problem.js).
//
// Like idle-proxy.cjs it uses ES5 syntax and built-ins only, and nothing in it may ever fail a call.

"use strict";

var childProcess = require("child_process");
var crypto = require("crypto");
var fs = require("fs");
var os = require("os");
var path = require("path");

var HOUR_MS = 3600000;
var WINDOW_MS = 6 * HOUR_MS;
var DAY_MS = 24 * HOUR_MS;
var KEEP_DAYS = 8;
// Enough for many thousand calls; only the newest part of a longer file counts.
var MAX_READ_BYTES = 1048576;
// A few failures are ordinary. This many that are also this large a part of the calls are not.
var MIN_FAILURES = 10;
var FAILED_PART = 1 / 3;
// One tool can fail nearly always while the others hide it in the total.
var FAILED_PART_OF_ONE_TOOL = 1 / 2;
// A person who stops a call gives no reason that names time. A host that gives none at all is taken to have given up after this long.
var GAVE_UP_MS = 60000;
// The fixed words every computer files under, so all of them reach the same issue. Both are part of its fingerprint: the numbers go beside them.
var MECHANISM = "desk-calls";
var REASON = "Many Desk calls on one computer got no answer";
// How a call ended, and what each failure is called in the issue.
var FAILURES = {
  starting: "turned away while Desk started",
  busy: "turned away while Desk was busy",
  "timeout-starting": "timed out before Desk had answered any call",
  timeout: "timed out after Desk had started",
  lost: "lost when the Desk server ended"
};

function hasText(value) {
  return typeof value === "string" && value.trim() !== "";
}

// As src/runtime/last-start.js resolveDeskStateDir.
function stateDir(env) {
  var home = hasText(env.HOME) ? env.HOME : os.homedir();
  return path.join(hasText(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(home, ".local", "state"), "ouroboros-skills", "desk");
}

function digest(text) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 32);
}

// As src/runtime/push-hold.js pushesHeld: a session told to send nothing starts no filing.
function sendsNothing(env) {
  var folder = env.CLAUDE_PROJECT_DIR;
  var key = hasText(env.COPILOT_AGENT_SESSION_ID) ? "s:" + env.COPILOT_AGENT_SESSION_ID : hasText(folder) && path.isAbsolute(folder) ? "f:" + path.resolve(folder) : null;
  return key !== null && fs.existsSync(path.join(stateDir(env), "push-holds", digest(key)));
}

// The code of an answer that turned the call away, and whether the server was open at the time; null for any other answer.
function turnedAway(message) {
  var result = message.result;
  if (!result || result.isError !== true || !Array.isArray(result.content) || !result.content[0]) return null;
  try {
    var payload = JSON.parse(result.content[0].text);
    // A save whose time ran out with nothing written, or with nobody able to say.
    if (payload.status === "not_saved" || payload.status === "unknown") return "timeout";
    if (payload.code !== "admitting" && payload.code !== "cancelled") return null;
    return payload.state === "ready" ? "busy" : "starting";
  } catch (error) {
    return null;
  }
}

// Follows calls from the host to their end. `record({ tool, outcome, ms })` gets each one once.
function createCallWatch(options) {
  var open = {};
  // Whether the server now running has answered a call: a call that times out before that was lost to the start.
  var answeredOne = false;

  function end(key, outcome) {
    var call = open[key];
    delete open[key];
    options.record({ tool: call.tool, outcome: outcome, ms: options.now() - call.at });
  }

  function lost(key) {
    if (open[key] !== undefined) end(key, "lost");
  }

  return {
    newServer: function () {
      answeredOne = false;
    },
    started: function (message) {
      var name = message.params && message.params.name;
      open[JSON.stringify(message.id)] = { tool: typeof name === "string" && /^[a-z_]{1,40}$/.test(name) ? name : "other", at: options.now() };
    },
    answered: function (message) {
      var key = JSON.stringify(message.id);
      if (open[key] === undefined) return;
      var refused = turnedAway(message);
      if (refused === null) answeredOne = true;
      end(key, refused === null ? "ok" : refused);
    },
    cancelled: function (params) {
      var key = JSON.stringify(params.requestId);
      if (open[key] === undefined) return;
      if (/time[d]?[ -]?out|deadline/i.test(String(params.reason)) || options.now() - open[key].at >= GAVE_UP_MS) end(key, answeredOne ? "timeout" : "timeout-starting");
      else delete open[key];
    },
    lost: lost,
    allLost: function () {
      Object.keys(open).forEach(lost);
    }
  };
}

function dayFile(dir, at) {
  return path.join(dir, new Date(at).toISOString().slice(0, 10) + ".log");
}

function readTail(file) {
  var fd;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    return "";
  }
  try {
    var size = fs.fstatSync(fd).size;
    var length = Math.min(size, MAX_READ_BYTES);
    var bytes = Buffer.alloc(length);
    return bytes.toString("utf8", 0, fs.readSync(fd, bytes, 0, length, size - length));
  } finally {
    fs.closeSync(fd);
  }
}

// The calls of the last WINDOW_MS, added up by tool and by ending. A line cut short or written over is skipped.
function countCalls(dir, now) {
  var counts = { total: 0, failed: 0, endings: {}, tools: {} };
  var files = [dayFile(dir, now - WINDOW_MS), dayFile(dir, now)];
  files.filter(function (file, index) { return files.indexOf(file) === index; }).forEach(function (file) {
    readTail(file).split("\n").forEach(function (line) {
      var found = /^(\d{13}) ([a-z_]+) ([a-z-]+) \d+$/.exec(line);
      if (found === null || Number(found[1]) <= now - WINDOW_MS || (found[3] !== "ok" && !FAILURES[found[3]])) return;
      var tool = counts.tools[found[2]] = counts.tools[found[2]] || { total: 0, failed: 0 };
      counts.total += 1;
      tool.total += 1;
      if (found[3] === "ok") return;
      counts.failed += 1;
      tool.failed += 1;
      counts.endings[found[3]] = (counts.endings[found[3]] || 0) + 1;
    });
  });
  return counts;
}

function tooMany(counts) {
  return (counts.failed >= MIN_FAILURES && counts.failed >= counts.total * FAILED_PART) || Object.keys(counts.tools).some(function (name) {
    var tool = counts.tools[name];
    return tool.failed >= MIN_FAILURES && tool.failed >= tool.total * FAILED_PART_OF_ONE_TOOL;
  });
}

// A name an agent made up is never published: only the tools this Desk lists are.
function ownTools(mcpRoot) {
  return JSON.parse(fs.readFileSync(path.join(mcpRoot, "desk-catalog.json"), "utf8")).tools.map(function (tool) { return tool.name; });
}

function describe(counts, mcpRoot) {
  var known = ownTools(mcpRoot);
  var endings = Object.keys(FAILURES).filter(function (ending) { return counts.endings[ending]; }).map(function (ending) {
    return counts.endings[ending] + " " + FAILURES[ending];
  });
  var worst = Object.keys(counts.tools).filter(function (name) { return counts.tools[name].failed > 0 && known.indexOf(name) !== -1; }).sort(function (a, b) {
    return counts.tools[b].failed - counts.tools[a].failed;
  }).slice(0, 5).map(function (name) {
    return name + " " + counts.tools[name].failed + " of " + counts.tools[name].total;
  });
  return "nothing yet. In the last " + WINDOW_MS / HOUR_MS + " hours " + counts.failed + " of " + counts.total + " calls failed: " + endings.join(", ") + "." +
    (worst.length > 0 ? " Failed calls by tool: " + worst.join(", ") + "." : "") +
    " The computer has " + os.cpus().length + " processor cores and its load over 15 minutes is " + Math.round(os.loadavg()[2]) + "." +
    " Each call is a line in `call-outcomes` in Desk's state folder.";
}

// Whether this computer may file now: once in WINDOW_MS, whichever session asks. The stamp is the one src/runtime/filer-throttle.js writes, and the filer clears `pending`.
function claimFiling(dir, now) {
  var file = path.join(dir, "filer-throttle", digest(MECHANISM + "\u0000" + REASON) + ".json");
  try {
    if (now - JSON.parse(fs.readFileSync(file, "utf8")).at < WINDOW_MS) return false;
  } catch (error) {
    // No stamp, or one that can't be read: this is the first.
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 448 });
  var temporary = file + "." + process.pid + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify({ at: now, pending: true }) + "\n", { mode: 384 });
  fs.renameSync(temporary, file);
  return true;
}

/* istanbul ignore next -- starts a real process; every test injects its own */
function startDetached(command, args, env) {
  // A test run never files a real issue.
  if (process.env.NODE_TEST_CONTEXT) return;
  var child = childProcess.spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true, env: env });
  child.on("error", function () {});
  child.unref();
}

// Writes each call's ending down and files when too many fail. `runs()` is `{ node, mcpRoot }` of the Desk server this session runs: its copy is there even when a host has removed the one this proxy came from.
function createRecorder(options) {
  var env = options.env;
  var launch = options.launch || startDetached;
  var dir = path.join(stateDir(env), "call-outcomes");
  var today = null;

  function openDay(now) {
    var file = dayFile(dir, now);
    if (file === today) return file;
    fs.mkdirSync(dir, { recursive: true, mode: 448 });
    fs.readdirSync(dir).forEach(function (name) {
      if (/^\d{4}-\d\d-\d\d\.log$/.test(name) && path.join(dir, name) < dayFile(dir, now - KEEP_DAYS * DAY_MS)) fs.unlinkSync(path.join(dir, name));
    });
    today = file;
    return file;
  }

  return function record(call) {
    try {
      var now = options.now();
      fs.appendFileSync(openDay(now), now + " " + call.tool + " " + call.outcome + " " + call.ms + "\n", { mode: 384 });
      if (call.outcome === "ok") return;
      var counts = countCalls(dir, now);
      if (!tooMany(counts) || sendsNothing(env)) return;
      var desk = options.runs();
      var filer = path.join(desk.mcpRoot, "scripts", "file-desk-problem.js");
      if (!fs.existsSync(filer) || !claimFiling(stateDir(env), now)) return;
      launch(desk.node, [
        filer, "--mechanism", MECHANISM, "--reason", REASON,
        "--host", hasText(env.COPILOT_AGENT_SESSION_ID) ? "copilot" : hasText(env.CLAUDE_PROJECT_DIR) ? "claude" : "unknown",
        "--fix-attempt", describe(counts, desk.mcpRoot)
      ], Object.assign({}, env, { DESK_PLUGIN_ROOT: path.dirname(desk.mcpRoot) }));
    } catch (error) {
      // Counting is never worth a call, and the next failure tries again.
    }
  };
}

module.exports = {
  MECHANISM: MECHANISM,
  REASON: REASON,
  createCallWatch: createCallWatch,
  createRecorder: createRecorder
};
