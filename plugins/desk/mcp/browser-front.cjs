// Desk's browser tools, on Desk's own MCP server.
//
// browser_context and browser_command run in their own process (web.cjs), which holds the browsers it opened. That process starts on the first browser call, so a chat that never opens a browser has none (#4460).
//
// bootstrap.cjs puts this between the host and whatever answers as Desk: the idle proxy, index.js in this process, index.js in another Node, or the "install Node" responder. It takes the browser calls out of the host's input, adds the two tools to every tools/list answer, and passes every other line on unchanged. Desk's server therefore never sees a browser call, and stopping it when it is idle leaves open browsers alone.
//
// Like bootstrap.cjs, it must parse and run on very old Node (8 and later): ES5 syntax and built-ins only.

"use strict";

var fs = require("fs");
var path = require("path");
var PassThrough = require("stream").PassThrough;

// When the host leaves, Desk stays this long for the answers of browser calls still running. Chosen 2026-12-31 for #4460: hosts give a server only a few seconds after closing its input. A call that takes longer still finishes and closes its browser in its own process.
var LAST_ANSWERS_MS = 5000;
// A browser it left behind can hold a dead process's output open, so its last lines get this long after it ends. Chosen 2026-12-31 for #4460.
var LAST_LINES_MS = 1000;

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

// Calls onLine for every whole line of the chunks it is given; rest() is what came after the last newline.
function lineReader(onLine) {
  var buffered = "";
  return {
    push: function (chunk) {
      var lines = (buffered + chunk).split("\n");
      buffered = lines.pop();
      lines.forEach(onLine);
    },
    rest: function () {
      return buffered;
    }
  };
}

function parse(line) {
  try {
    var message = JSON.parse(line);
    return message !== null && typeof message === "object" ? message : null;
  } catch (error) {
    return null;
  }
}

// The names of what this process runs with that can write a signed-in page to a log or a debugger. Browser answers pass through it, so the browser process names these too before it opens a person's browser (debuggingOn in web.cjs). It inherits the environment and reads that itself. `-e` is how Claude Code and Codex start Desk.
function relayDebugging() {
  var on = process.execArgv.filter(function (arg) {
    return /^-/.test(arg) && !/^(?:-e|--eval|--test|--test-(?:name|skip)-pattern=.*)$/.test(arg);
  }).map(function (arg) {
    return arg.split("=")[0];
  });
  try {
    if (require("inspector").url()) on.push("an attached Node inspector");
  } catch (error) { /* this Node was built without one */ }
  return on;
}

// options: { stdin, stdout, stderr, tools (the browser tools' definitions), launch() -> child with piped stdin and stdout, available() -> false when no Node here can run the browser process, debugging, setTimer, clearTimer }
// Returns { input, output } to use in place of the host's stdin and stdout.
function browserFront(options) {
  var stdout = options.stdout;
  var setTimer = options.setTimer || setTimeout;
  var clearTimer = options.clearTimer || clearTimeout;
  var debugging = options.debugging || relayDebugging;
  var names = options.tools.map(function (tool) {
    return tool.name;
  });
  var input = new PassThrough();
  // The tools/list requests that have no answer yet.
  var lists = {};
  // The running browser process: { child, pending (its calls without an answer, by id), told (the debugging it knows of) }.
  var browser = null;
  // Every call without an answer, also those of a browser process that is ending.
  var unanswered = 0;
  var hostGone = false;
  var lastAnswers = null;
  var lastLine = "";

  function settled() {
    if (!hostGone || unanswered > 0 || lastAnswers === "done") return;
    if (lastAnswers !== null) clearTimer(lastAnswers);
    lastAnswers = "done";
    input.end(lastLine);
  }

  function answered(started, key) {
    if (!started.pending[key]) return;
    delete started.pending[key];
    unanswered -= 1;
    settled();
  }

  function start() {
    var started = { child: options.launch(), pending: {}, told: "[]" };
    var ended = false;
    var fromBrowser = lineReader(function (line) {
      var message = parse(line);
      if (message === null) return;
      stdout.write(line + "\n");
      answered(started, JSON.stringify(message.id));
    });
    // Calls the process left unanswered get an answer that says what to do next.
    function finish(why) {
      if (ended) return;
      ended = true;
      if (browser === started) browser = null;
      Object.keys(started.pending).forEach(function (key) {
        stdout.write(JSON.stringify(failure(JSON.parse(key), why)) + "\n");
        answered(started, key);
      });
    }
    started.child.on("error", function (error) {
      options.stderr.write("[desk-mcp] browser: " + describe(error) + "\n");
      if (started.child.pid === undefined) finish("could not start: " + describe(error));
    });
    // Node gives a child no streams when this process has too many files open.
    if (!started.child.stdin || !started.child.stdout) throw new Error("it has no input or output");
    started.child.stdout.setEncoding("utf8");
    started.child.stdout.on("data", fromBrowser.push);
    // A write to a process that just ended; its exit reports it.
    started.child.stdin.on("error", function () {});
    started.child.on("exit", function (code, signal) {
      if (browser === started) browser = null;
      var why = "stopped (" + (signal ? "signal " + signal : "exit code " + code) + ")";
      var timer = setTimer(function () {
        finish(why);
      }, LAST_LINES_MS);
      started.child.on("close", function () {
        clearTimer(timer);
        finish(why);
      });
    });
    return started;
  }

  function failure(id, why) {
    var next = why.indexOf("could not start") === 0
      ? ", so no browser opened. Make the same call again. If it still can't start, restart this session, and if that doesn't help, reinstall Desk."
      : ", so this call has no answer and its browsers can no longer be used. Open one again with browser_context; that starts a new process.";
    return {
      jsonrpc: "2.0",
      id: id,
      result: { content: [{ type: "text", text: "Desk's browser process " + why + next }], isError: true }
    };
  }

  function callBrowser(message, line) {
    if (browser === null) {
      try {
        browser = start();
      } catch (error) {
        options.stderr.write("[desk-mcp] browser: " + describe(error) + "\n");
        stdout.write(JSON.stringify(failure(message.id, "could not start: " + describe(error))) + "\n");
        return;
      }
    }
    browser.pending[JSON.stringify(message.id)] = true;
    unanswered += 1;
    // Debugging can come on while the browser is open, so this is read at every call.
    var on = JSON.stringify(debugging());
    if (on !== browser.told) {
      browser.told = on;
      browser.child.stdin.write("{\"jsonrpc\":\"2.0\",\"method\":\"notifications/desk/relay\",\"params\":{\"debugging\":" + on + "}}\n");
    }
    browser.child.stdin.write(line + "\n");
  }

  // Whether this line is for the browser process.
  function taken(line) {
    var message = parse(line);
    if (message === null) return false;
    var params = message.params || {};
    if (message.method === "tools/list" && message.id !== undefined) lists[JSON.stringify(message.id)] = true;
    // The browser process finishes a call it has started, and Desk's server never had it.
    if (message.method === "notifications/cancelled") return browser !== null && browser.pending[JSON.stringify(params.requestId)] === true;
    if (message.method !== "tools/call" || message.id === undefined || names.indexOf(params.name) === -1) return false;
    // Desk's own answer then says which Node to install.
    if (options.available && !options.available()) return false;
    callBrowser(message, line);
    return true;
  }

  var fromHost = lineReader(function (line) {
    if (!taken(line)) input.write(line + "\n");
  });

  function hostEnded() {
    if (hostGone) return;
    var rest = fromHost.rest();
    if (rest !== "" && !taken(rest)) lastLine = rest;
    hostGone = true;
    // It answers what it has, closes its browsers and leaves.
    if (browser !== null) browser.child.stdin.end();
    if (unanswered > 0) {
      lastAnswers = setTimer(function () {
        unanswered = 0;
        settled();
      }, LAST_ANSWERS_MS);
    }
    settled();
  }

  // The host's input is read once something listens for it, so nothing is lost while the bootstrap still picks a Node.
  input.on("newListener", function attach(event) {
    if (event !== "data") return;
    input.removeListener("newListener", attach);
    var stdin = options.stdin;
    stdin.setEncoding("utf8");
    stdin.on("data", fromHost.push);
    stdin.on("end", hostEnded);
    stdin.on("error", function (error) {
      if (browser !== null) browser.child.stdin.end();
      input.emit("error", error);
    });
    if (stdin.resume) stdin.resume();
  });

  // Whether the host's stream takes more; Desk's server waits for "drain" when it does not.
  var room = true;
  var toHost = lineReader(function (line) {
    if (Object.keys(lists).length > 0) line = withBrowserTools(line);
    room = stdout.write(line + "\n") !== false;
  });

  function withBrowserTools(line) {
    var message = parse(line);
    var key = message === null ? undefined : JSON.stringify(message.id);
    if (key === undefined || !lists[key] || message.method !== undefined) return line;
    delete lists[key];
    if (!message.result || !Array.isArray(message.result.tools)) return line;
    var listed = message.result.tools.map(function (tool) {
      return tool.name;
    });
    message.result.tools = message.result.tools.concat(options.tools.filter(function (tool) {
      return listed.indexOf(tool.name) === -1;
    }));
    return JSON.stringify(message);
  }

  var output = {
    // As on a stream, `written` is called once everything up to here has left this process.
    write: function (chunk, written) {
      room = true;
      toHost.push(chunk);
      if (written) stdout.write("", written);
      return room;
    },
    on: function (event, listener) {
      if (stdout.on) stdout.on(event, listener);
      return output;
    },
    removeListener: function (event, listener) {
      if (stdout.removeListener) stdout.removeListener(event, listener);
      return output;
    }
  };
  // Desk's server stops answering once these say the host's output is closed.
  ["destroyed", "writableEnded"].forEach(function (name) {
    Object.defineProperty(output, name, {
      get: function () {
        return stdout[name];
      }
    });
  });
  return { input: input, output: output };
}

// The command that starts the browser process. `mcpRoot` is the Desk copy to run web.cjs from.
// The Node this process runs on may have been uninstalled since, and the folder the host started in may be gone.
function browserLaunch(options) {
  var folder = options.cwd !== null && fs.existsSync(options.cwd) ? options.cwd : path.parse(options.mcpRoot).root;
  var env = Object.assign({}, options.env);
  if (env.DESK_PLUGIN_ROOT) env.DESK_PLUGIN_ROOT = path.dirname(options.mcpRoot);
  return {
    command: fs.existsSync(options.node) ? options.node : "node",
    args: [path.join(options.mcpRoot, "web.cjs")],
    options: { stdio: ["pipe", "pipe", "inherit"], env: env, cwd: folder, windowsHide: true }
  };
}

module.exports = { browserFront: browserFront, browserLaunch: browserLaunch, relayDebugging: relayDebugging };
