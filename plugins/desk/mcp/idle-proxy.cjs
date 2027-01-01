// Desk MCP idle proxy: what bootstrap.cjs runs to supervise index.js under the selected Node.
//
// A Desk server holds about 200 MB once it has loaded its runtime, its tools and its search index, and a host keeps one per hosted session for days. This proxy is the process the host talks to: it holds none of that. It starts the real server (index.js) as a child, passes the MCP stream through line by line, and when nothing has crossed it for DESK_MCP_IDLE_MS (3 minutes by default) and no call is waiting for an answer, it ends the child, which gives all of that memory back. A child can ask to be kept for up to 30 minutes instead (STARTING_KEEP_MS), when it turned a call away, its start is still running or it is still working out the full desk_status detail somebody asked for, and one stuck in its start is replaced at once. The next message from the host starts a new child first: the proxy replays the `initialize` handshake the host already sent (the child's answer to that replay is dropped, so the host never sees a second handshake) and then delivers the message.
//
// Before the first server is up the proxy answers `initialize`, `ping`, `tools/list` and `server/discover` itself (options.front), so a busy machine has only this small file to load before the host is answered: a host gives up on a server that takes longer than its limit, 60 seconds in Copilot. The first server is then started like any later one, by replaying that handshake.
//
// A new child runs the newest compatible installed Desk, not the copy this proxy was installed with (bootstrap.cjs newestDesk), so an idle session follows Desk releases without a restart, and a session whose copy a host removed keeps working on the next call.
//
// DESK_MCP_IDLE_MS=0 turns the release off: bootstrap.cjs then runs index.js in this process, as before.
//
// Like bootstrap.cjs it uses ES5 syntax and built-ins only.

"use strict";

var childProcess = require("child_process");
var crypto = require("crypto");
var path = require("path");
var v8 = require("v8");
var vm = require("vm");
var lateAnswer = require("./src/runtime/late-answer.cjs");
var callOutcomes = require("./call-outcomes.cjs");

var DEFAULT_IDLE_MS = 180000;
// A server that turned a call away because it was still starting is kept this long for the retry. An agent on a busy machine can take longer than the idle time to send it, and a new server would start from nothing and turn it away again (#4199).
var STARTING_KEEP_MS = 1800000;
// A child told to stop (its stdin closed) gets this long to finish before it is killed.
var STOP_GRACE_MS = 5000;
// A call the host never cancelled and the child never answered stops holding the child up after this long.
var STALE_CALL_MS = 3600000;
// A server that ends this soon after it started counts as crashing on start; this many in a row end the proxy instead of respawning forever.
var QUICK_CRASH_MS = 10000;
var MAX_QUICK_CRASHES = 3;
var PARENT_CHECK_MS = 5000;
var RESUME_ID = "desk-idle-proxy-resume";
// Focus handoff. A Desk server remembers the task in focus only in its own memory, so an idle stop would lose it. A server started by this proxy has a private IPC channel to it (never the host's stdio): at an idle stop the proxy asks for the focus and keeps it in its own memory only, and the next server, once it has said hello, is asked to restore it after checking the desk and the card. The server's stdin is closed once the snapshot arrives or FOCUS_WAIT_MS has passed, and an answer still counts until the server has left. The hello waits at most FOCUS_WAIT_MS and the host's messages wait for the restore at most RESTORE_WAIT_MS, both counted from the answer to the replayed initialize; after that they go to the same server, which goes on starting. A server whose channel fails during a restore is ended, by RETIRE_TOTAL_MS from the same start. What cannot be restored becomes a visible "unknown" note, never a silent "no task in focus".
var FOCUS_WAIT_MS = 2000;
// A restore waits for the server's admission. On a GitHub Windows machine running about six times slower than usual that passed 2 s in every restart (#4071), and giving up then costs the focus, so it gets 10 s: an agent's estimate of 28 December 2026 from that one machine. Hosts allow a call far longer.
var RESTORE_WAIT_MS = 10000;
var RETIRE_TOTAL_MS = RESTORE_WAIT_MS + 3000;
var RESTORE_OUTCOMES = ["restored", "undeclared", "already_declared", "card_missing", "scope_changed", "unknown"];
var FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

// The idle time from DESK_MCP_IDLE_MS: a whole number of milliseconds, 0 for never, the default when unset or unreadable.
function idleMs(env) {
  var text = env.DESK_MCP_IDLE_MS;
  if (text === undefined || String(text).trim() === "") return DEFAULT_IDLE_MS;
  var value = Number(text);
  return isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_IDLE_MS;
}

var LIST_ID = "desk-idle-proxy-list";
// A host that was answered normally asks for the tools at once, and the first server starts after that. One that does not ask gets its server started after this long, or on its first call.
var LIST_WAIT_MS = 10000;
// The server answers a slow task_update itself after 45 s (runtime/save-receipt.js), but not while it is still starting or while a Git call holds its only thread, which a commit hook can do for 10 minutes. So this process, which does nothing else, answers after 50 s: an agent's choice of 28 December 2026 for #4405, between the server's 45 and the 60 that common clients wait.
var UPDATE_WAIT_MS = 50000;
// A restarting host gives a running call about 20 s, and most answers take longer than that on a busy computer. An agent's choice of 1 January 2027, for #4405.
var WRITTEN_WAIT_MS = 12000;
// As long as a server keeps its own record of a save (RECORD_MS in runtime/save-receipt.js), chosen with it.
var UNSURE_MS = 86400000;

function parse(line) {
  try {
    var message = JSON.parse(line);
    return message !== null && typeof message === "object" && !Array.isArray(message) ? message : null;
  } catch (error) {
    return null;
  }
}

function hasId(message) {
  return message.id !== undefined && message.id !== null;
}

// The answer index.js would give to `initialize` (src/runtime/front-door.js). A test keeps the two the same.
function handshakeResult(message, version) {
  var asked = message.params ? message.params.protocolVersion : undefined;
  return {
    protocolVersion: asked === undefined || asked === null ? "2025-06-18" : asked,
    capabilities: { tools: { listChanged: true } },
    serverInfo: { name: "desk-mcp", version: version }
  };
}

// options.front: { version, tools }, what the host is told before the first server is up; without it the first server answers for itself.
// options: { launchChild(token, binding, stalls, owed) -> child, makeToken() -> string, compact() (collects garbage once a server has ended), stdin, stdout, stderr, idleMs, now, setTimer, clearTimer, exit, signals, kill }
// The child is { stdin, stdout, kill(signal), on(event, listener) } like a child_process child with piped stdin and stdout. A child that also has send() (a private IPC channel) can hand its focus over, see the focus handoff comment above.
function createIdleProxy(options) {
  var child = null;
  var gen = null;
  var stopping = false;
  var resuming = false;
  var clientEnded = false;
  var queue = [];
  var initRequest = null;
  var initRequestId = null;
  var initAnswered = false;
  var initialized = null;
  var logLevel = null;
  var clientCalls = {};
  // Every task_update the host has not cancelled or had answered, and every desk_save, by its id: { id, tool, content, entry (its line), timer, gen (the server it was sent to), key, progress, unread, answered, earlier }.
  var updates = {};
  // task_updates sent to a server that keeps no records on the disk (an older Desk, or one that can't write its folder), whose caller has no final answer yet, by content. The same call sent again must not run twice, so it is answered from here: { gen, message (the answer, once it came), gone (it won't come), asked (the server itself said "saving", so it knows the call), at }.
  var unsure = {};
  var inFlightToolsList = {};
  var serverCalls = {};
  var serverGens = {};
  var retiredServerIds = {};
  var handoff = null;
  var launchBinding = "";
  var hold = null;
  var nextIpcId = 1;
  var lastTraffic = options.now();
  var idleTimer = null;
  var killTimer = null;
  var windowTimer = null;
  var snapTimer = null;
  var finished = null;
  var startedAt = 0;
  var quickCrashes = 0;
  // How many servers this proxy has replaced because they were stuck starting. Each new server is told, and waits twice as long as the last before it asks.
  var stalls = 0;
  // What the last server was being kept for, as that server wrote it. A replacement is told, so it is kept for the same calls.
  var owed = null;
  // A server that was stuck is being ended, and its replacement starts as soon as it is gone, whether or not a message waits.
  var replacing = false;
  // Whether a server was started after a crash for calls that are still owed, since the host last spoke. Only one is, so a server that keeps crashing waits for the host.
  var restartedForOwed = false;
  var signalled = false;
  var pendingInitial = [];
  var detachListeners;
  var front = options.front || null;
  // The tool list the host was last given, and whether a server still has to confirm it.
  var toldTools = front === null ? null : front.tools;
  var checkingList = false;
  // Whether some server has answered the handshake and listed its tools. Until then, with a front, a server that ends failed to start.
  var everUp = false;
  var launchTimer = null;
  var buffered = "";

  // Every tool call is followed to its end, whether or not a server is there to take it.
  var calls = callOutcomes.createCallWatch({ now: options.now, record: options.recordCall || function () {} });

  function touch() {
    lastTraffic = options.now();
  }

  function track(calls, id) {
    calls[JSON.stringify(id)] = options.now();
  }

  function live(calls) {
    var cutoff = options.now() - STALE_CALL_MS;
    return Object.keys(calls).some(function (key) {
      return calls[key] > cutoff;
    });
  }

  function writeToChild(line) {
    child.stdin.write(line + "\n");
  }

  // A line is written to the server at one place: from here on its call, if it is one, is the server's to answer or the crash's to fail.
  // The host's own limit runs while a call is held here, so the server is told how much of it is gone.
  function lineOf(entry) {
    var heldMs = entry.at === undefined ? 0 : options.now() - entry.at;
    if (heldMs < 1000 || entry.message === null || entry.message.method !== "tools/call") return entry.line;
    var message = parse(entry.line);
    message.params = Object.assign({}, message.params);
    message.params._meta = Object.assign({}, message.params._meta, { "desk/heldMs": heldMs });
    return JSON.stringify(message);
  }

  function forward(entry) {
    writeToChild(lineOf(entry));
    var message = entry.message;
    if (message !== null && hasId(message) && message.method !== undefined) {
      track(clientCalls, message.id);
      var update = updates[JSON.stringify(message.id)];
      if (update) {
        update.gen = gen;
        update.key = lateAnswer.updateKey(gen.token, message.id);
      }
      if (message.method === "tools/call") gen.sawToolCall = true;
      if (message.method === "tools/list") inFlightToolsList[JSON.stringify(message.id)] = entry;
    }
  }

  function toClient(line) {
    options.stdout.write(line + "\n");
  }

  function logHandoff(kind) {
    options.stderr.write("[desk-mcp] idle proxy: focus handoff " + kind + "\n");
  }

  function finish(code) {
    if (finished !== null) return;
    finished = { code: code };
    clearTimer();
    dropUpdates();
    options.exit(code);
  }

  // The kill deadline of a server being ended is absolute: only finishing the proxy cancels it.
  function clearTimer(keepKill) {
    [idleTimer, keepKill ? null : killTimer, windowTimer, snapTimer, launchTimer].forEach(function (timer) {
      if (timer !== null) options.clearTimer(timer);
    });
    idleTimer = null;
    if (!keepKill) killTimer = null;
    windowTimer = null;
    snapTimer = null;
    launchTimer = null;
  }

  function armIdle(delay) {
    if (options.idleMs <= 0 || clientEnded) return;
    if (idleTimer !== null) options.clearTimer(idleTimer);
    idleTimer = options.setTimer(checkIdle, delay);
  }

  function checkIdle() {
    idleTimer = null;
    if (child === null || stopping || resuming) return;
    var quiet = options.now() - lastTraffic;
    var left = Math.max(options.idleMs - quiet, gen.keepUntil - options.now());
    if (left > 0 || live(clientCalls) || live(serverCalls)) {
      armIdle(left > 0 ? left : options.idleMs);
      return;
    }
    stop();
  }

  // A server stuck starting asks to be replaced. It is stopped as an idle one is, once every call it was given is answered, so no call is lost or left in doubt; what arrives meanwhile waits for the next server. That one starts even when nothing waits, so an agent told to try again later finds it ready (#4474).
  function replaceStalled(g) {
    if (!g.stalled || g !== gen || stopping || resuming || live(clientCalls) || live(serverCalls)) return;
    stalls += 1;
    replacing = true;
    // index.js starts its admission once it has answered a tool list.
    checkingList = true;
    options.stderr.write("[desk-mcp] idle proxy: the server is stuck starting; replacing it\n");
    stop();
  }

  function sendIpc(g, message, onError = function () {}) {
    message.desk = "focus-handoff";
    message.v = 1;
    message.token = g.token;
    try {
      g.child.send(message, function (error) {
        if (error) onError();
      });
    } catch (error) {
      onError();
    }
  }

  function endStdin(g) {
    if (g.stdinEnded) return;
    g.stdinEnded = true;
    try {
      g.child.stdin.end();
    } catch (error) {
      // The exit event below still arrives.
    }
  }

  // Ends the child by closing its stdin, which is how index.js shuts down cleanly; a child that does not leave is killed. A child that supports the handoff is first asked for its focus, which the proxy keeps in its own memory only; the whole stop is still bounded by STOP_GRACE_MS from here.
  function stop() {
    if (launchTimer !== null) options.clearTimer(launchTimer);
    launchTimer = null;
    stopping = true;
    var g = gen;
    var stopped = child;
    killTimer = options.setTimer(function () {
      killTimer = null;
      stopped.kill("SIGKILL");
    }, STOP_GRACE_MS);
    if (clientEnded || !g.ipcCapable || !g.helloSeen || g.ipcClosed) {
      // This server cannot hand its focus over, but it served calls: what it held is unknown, never known to be nothing.
      if (!clientEnded && (g.sawToolCall || g.carried)) {
        handoff = { unknown: g.ipcClosed ? "snapshot_unavailable" : "child_unsupported" };
        if (g.ipcClosed) logHandoff("snapshot_unavailable: the channel closed");
      }
      return endStdin(g);
    }
    g.snapId = nextIpcId++;
    snapTimer = options.setTimer(function () {
      snapTimer = null;
      // A busy server can still answer on its way out (#4115), so the question stays open until it has left.
      endStdin(g);
    }, FOCUS_WAIT_MS);
    sendIpc(g, { op: "snapshot", id: g.snapId }, function () {
      snapshotFailed(g, "the request could not be sent");
    });
  }

  function snapshotFailed(g, why) {
    if (g !== gen || g.snapId === null) return;
    g.snapId = null;
    options.clearTimer(snapTimer);
    snapTimer = null;
    if (g.sawToolCall || g.carried) {
      handoff = { unknown: "snapshot_unavailable" };
      logHandoff("snapshot_unavailable: " + why);
    }
    endStdin(g);
  }

  function validTask(task) {
    return task === null || (task !== null && typeof task === "object" && typeof task.track === "string" && typeof task.slug === "string");
  }

  function takeSnapshot(g, message) {
    if (g.snapId === null || message.id !== g.snapId) return;
    var snapshot = message.snapshot;
    if (snapshot !== null && typeof snapshot === "object" && snapshot.declared === true && validTask(snapshot.task) && typeof snapshot.scope === "string") {
      handoff = { snapshot: { declared: true, task: snapshot.task === null ? null : { track: snapshot.task.track, slug: snapshot.task.slug }, scope: snapshot.scope } };
    } else if (snapshot !== null && typeof snapshot === "object" && snapshot.declared === false && snapshot.unknownPrior === true) {
      handoff = { unknown: "prior_unknown" };
    } else if (snapshot !== null && typeof snapshot === "object" && snapshot.declared === false) {
      handoff = null;
    } else {
      return snapshotFailed(g, "the answer could not be read");
    }
    g.snapId = null;
    options.clearTimer(snapTimer);
    snapTimer = null;
    endStdin(g);
  }

  function notUpYet() {
    return front !== null && !everUp;
  }

  // What the host is still owed when the first server cannot start.
  function unanswered() {
    return initAnswered ? queue : pendingInitial;
  }

  function launchAfter(delay) {
    if (launchTimer !== null) options.clearTimer(launchTimer);
    launchTimer = options.setTimer(function () {
      launchTimer = null;
      ensureChild();
    }, delay);
  }

  function handoffToDegraded(fn, arg, entries) {
    var rest = buffered;
    buffered = "";
    child = null;
    gen = null;
    finished = { code: 1 };
    clearTimer();
    dropUpdates();
    detachListeners();
    calls.allLost();
    fn(arg, entries.filter(function (entry) { return !isListCheck(entry); }).map(function (entry) {
      return entry.line;
    }));
    // Lines that came in the same read go to whoever listens now.
    if (rest !== "") options.stdin.unshift(rest);
  }

  function start(isInitial) {
    if (launchTimer !== null) options.clearTimer(launchTimer);
    launchTimer = null;
    var started;
    var token = options.makeToken();
    try {
      started = options.launchChild(token, launchBinding, stalls, owed);
    } catch (error) {
      if (options.onChildStartupFailed && options.onChildStartupFailed(String(error))) {
        return start(isInitial);
      }
      return error;
    }
    child = started;
    calls.newServer();
    var g = {
      child: started,
      token: token,
      ipcCapable: typeof started.send === "function",
      helloSeen: false,
      answered: false,
      sawToolCall: false,
      stalled: false,
      carried: false,
      supportTimedOut: false,
      lateNoted: false,
      stdinEnded: false,
      retired: false,
      keepUntil: 0,
      ipcClosed: false,
      left: false,
      snapId: null,
      lateSaves: null
    };
    gen = g;
    stopping = false;
    startedAt = options.now();
    var buffered = "";
    started.stdout.setEncoding("utf8");
    started.stdout.on("data", function (chunk) {
      buffered += chunk;
      var newline = buffered.indexOf("\n");
      while (newline !== -1) {
        fromChild(g, buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
      }
    });
    started.stdin.on("error", function () {
      // A child that is gone: its exit event says so.
    });
    started.on("error", function (error) {
      if (isInitial && started.pid === undefined) {
        if (options.onChildStartupFailed && options.onChildStartupFailed(String(error))) {
          child = null;
          gen = null;
          clearTimer();
          queue = unanswered().slice();
          ensureChild(true);
          return;
        }
        if (options.onSpawnError) {
          handoffToDegraded(options.onSpawnError, error, unanswered());
          return;
        }
      }
      options.stderr.write("[desk-mcp] idle proxy: " + String(error) + "\n");
    });
    started.on("exit", function (code, signal) {
      onExit(started, code, signal);
    });
    if (g.ipcCapable) {
      started.on("message", function (message) {
        onIpc(g, message);
      });
      started.on("disconnect", function () {
        onDisconnect(g);
      });
    }
    touch();
    armIdle(options.idleMs);
    if (initAnswered) {
      resuming = true;
      hold = null;
      var replay = parse(initRequest);
      replay.id = RESUME_ID;
      writeToChild(JSON.stringify(replay));
    } else {
      flush();
    }
    return null;
  }

  function flush() {
    var entries = queue;
    queue = [];
    entries.forEach(forward);
  }

  // The hold on the host's messages ends: they go to the server, and idle checking, which skipped the hold, starts again.
  function release() {
    if (windowTimer !== null) options.clearTimer(windowTimer);
    windowTimer = null;
    hold = null;
    resuming = false;
    oweListCheck();
    flush();
    if (clientEnded && !stopping) return stop();
    armIdle(options.idleMs);
  }

  // The channel failed after something that could have changed the server's focus was sent: this server may or may not hold it, and can't be told. It is ended and its successor is told the focus is unknown.
  function retire() {
    var g = gen;
    options.clearTimer(windowTimer);
    windowTimer = null;
    var spent = options.now() - hold.origin;
    hold = null;
    g.retired = true;
    stopping = true;
    if (g.ipcCapable && !g.ipcClosed) sendIpc(g, { op: "abort", id: g.restoreId });
    endStdin(g);
    var retired = child;
    killTimer = options.setTimer(function () {
      killTimer = null;
      retired.kill("SIGKILL");
    }, Math.max(0, RETIRE_TOTAL_MS - spent));
    logHandoff("restore_timeout");
  }

  function beginHold() {
    var g = gen;
    if (handoff === null) return release();
    if (!g.ipcCapable) return release();
    hold = { origin: options.now(), phase: "support", restoreId: null, commit: false };
    windowTimer = options.setTimer(onWindow, FOCUS_WAIT_MS);
    if (g.helloSeen) sendRestore();
  }

  function sendRestore() {
    var g = gen;
    var left = Math.max(0, RESTORE_WAIT_MS - (options.now() - hold.origin));
    options.clearTimer(windowTimer);
    windowTimer = options.setTimer(onWindow, left);
    var request = { op: "restore", id: nextIpcId++, budgetMs: left };
    if (handoff.snapshot) request.snapshot = handoff.snapshot;
    else request.unknown = handoff.unknown;
    hold.phase = "restoring";
    hold.restoreId = request.id;
    hold.commit = handoff.snapshot !== undefined;
    g.restoreId = request.id;
    g.carried = true;
    handoff = null;
    sendIpc(g, request, function () {
      if (hold === null || stopping || g !== gen || hold.restoreId !== request.id) return;
      restoreEnded("restore_failed");
    });
  }

  // The channel failed during a restore (a send that failed, or it closed): a note-only restore changes nothing, so the messages are released; one that may have committed retires the server.
  function restoreEnded(kind) {
    if (hold.commit) return retire();
    logHandoff(kind);
    release();
  }

  function onWindow() {
    windowTimer = null;
    if (hold === null) return;
    if (hold.phase === "support") {
      gen.supportTimedOut = true;
      handoff = { unknown: "support_unconfirmed" };
      logHandoff("support_unconfirmed");
      return release();
    }
    // The server is still starting, so ending it would throw that start away (#4474). It holds the right focus if the restore got there after all, and the note counts only if it did not.
    if (hold.commit) sendIpc(gen, { op: "restore", id: nextIpcId++, budgetMs: FOCUS_WAIT_MS, unknown: "restore_timeout" });
    logHandoff("restore_timeout");
    release();
  }

  function onDisconnect(g) {
    g.ipcClosed = true;
    if (g !== gen) return;
    // Once its stdin is closed, a server closes the channel by leaving, and its exit reports that.
    if (g.snapId !== null && !g.stdinEnded) snapshotFailed(g, "the channel closed");
    // A server already being ended has its kill deadline.
    if (hold === null || stopping) return;
    if (hold.phase === "support") {
      handoff = { unknown: "channel_closed" };
      logHandoff("channel_closed");
      return release();
    }
    restoreEnded("channel_closed");
  }

  function onIpc(g, message) {
    if (g !== gen || g.retired) return;
    if (message === null || typeof message !== "object" || message.desk !== "focus-handoff" || message.v !== 1 || message.token !== g.token) return;
    if (message.op === "hello") {
      g.helloSeen = true;
      // No timer means the host's stream has ended: nothing is left to restore for.
      if (hold !== null && hold.phase === "support" && windowTimer !== null) sendRestore();
      else if (hold === null && g.supportTimedOut && !g.lateNoted) {
        g.lateNoted = true;
        sendIpc(g, { op: "restore", id: nextIpcId++, budgetMs: FOCUS_WAIT_MS, unknown: "hello_late" });
      }
    } else if (message.op === "binding" && typeof message.binding === "string") {
      launchBinding = message.binding;
    } else if (message.op === "updates" && typeof message.dir === "string") {
      g.lateSaves = message.dir;
      // This server keeps records from here on, so it answers the same call sent again itself.
      Object.keys(unsure).forEach(function (content) {
        if (unsure[content].gen !== g) return;
        waitingFor(unsure[content]).forEach(function (update) {
          update.earlier = null;
          forward(update.entry);
        });
        delete unsure[content];
      });
    } else if (message.op === "update") {
      Object.keys(updates).forEach(function (key) {
        if (updates[key].gen === g && updates[key].key === message.key) updates[key].progress = { waiting_on: message.waiting_on, saved: message.saved, written: message.written === true };
        else return;
        answerWritten(updates[key]);
      });
    } else if (message.op === "starting") {
      var longest = options.now() + STARTING_KEEP_MS;
      g.keepUntil = message.waiting !== true ? 0 : typeof message.until === "number" ? Math.min(message.until, longest) : longest;
      owed = message.waiting === true && message.owed ? message.owed : null;
      // A step that was stuck has ended since.
      g.stalled = false;
      // The timer may be set for the longer time, so set it again.
      armIdle(options.idleMs);
    } else if (message.op === "stalled") {
      g.stalled = true;
      owed = message.owed || null;
      replaceStalled(g);
    } else if (message.op === "snapshot-result") {
      takeSnapshot(g, message);
    } else if (message.op === "restore-result" && hold !== null && hold.phase === "restoring" && message.id === hold.restoreId) {
      var outcome = RESTORE_OUTCOMES.indexOf(message.outcome) === -1 ? "unknown" : message.outcome;
      logHandoff(outcome);
      // A server that ran out of its own time (an older Desk stops at 2 s) answers "unknown" without noting it.
      if (outcome === "unknown" && hold.commit) sendIpc(g, { op: "restore", id: nextIpcId++, budgetMs: FOCUS_WAIT_MS, unknown: "restore_unknown" });
      release();
    }
  }

  function moveServerCalls(g) {
    if (Object.keys(retiredServerIds).length > 1000) retiredServerIds = {};
    Object.keys(serverGens).forEach(function (key) {
      retiredServerIds[key] = true;
    });
    serverCalls = {};
    serverGens = {};
  }

  function isListCheck(entry) {
    return entry.listCheck === true;
  }

  function listCheckEntry() {
    return { line: JSON.stringify({ jsonrpc: "2.0", id: LIST_ID, method: "tools/list" }), message: null, listCheck: true };
  }

  // A check the last server never answered goes to the next one, first.
  function oweListCheck() {
    if (checkingList && !queue.some(isListCheck)) queue.unshift(listCheckEntry());
  }

  // Answers the host's request for the tool list while no server is ready to: a restart on a busy machine can take longer than the 60 seconds Copilot waits, and Copilot then drops every Desk tool from the chat. The server that starts confirms the list.
  function answerKnownList(message) {
    if (!initAnswered || toldTools === null || message === null || message.method !== "tools/list" || !hasId(message)) return false;
    toClient(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: toldTools } }));
    if (!checkingList) {
      checkingList = true;
      queue.push(listCheckEntry());
    }
    return true;
  }

  function requeueToolsList() {
    var listEntries = [];
    oweListCheck();
    Object.keys(inFlightToolsList).forEach(function (key) {
      delete clientCalls[key];
      listEntries.push(inFlightToolsList[key]);
    });
    inFlightToolsList = {};
    if (listEntries.length > 0) queue = listEntries.concat(queue);
  }

  function failLostCalls(reason) {
    var lost = Object.keys(clientCalls);
    clientCalls = {};
    lost.forEach(function (key) {
      var update = updates[key];
      if (update) {
        dropUpdate(key);
        if (update.answered) return;
        if (update.gen.lateSaves === null) {
          calls.lost(key);
          // It may have written, so the same call is never run as new.
          keepUnsure(update, {});
          unsure[update.content].gone = true;
          return answerUpdate(update.id, lateAnswer.cannotTell(false, update.tool, update.repeatable));
        }
      }
      calls.lost(key);
      toClient(JSON.stringify({
        jsonrpc: "2.0",
        id: JSON.parse(key),
        error: { code: -32603, message: "The Desk server " + reason + " before it answered. It restarts on the next call: retry this call. If it keeps happening, file it with friction_add (about: \"system\") including this message." }
      }));
    });
  }

  function onExit(exited, code, signal) {
    if (exited !== child || finished !== null) return;
    var g = gen;
    g.left = true;
    if (g.snapId !== null && !clientEnded && !signalled) {
      // The exit can be seen before an answer the server had already sent, so read what has arrived first.
      setImmediate(function () {
        if (g.snapId !== null && finished === null) snapshotFailed(g, "no answer before the server left");
        onExit(exited, code, signal);
      });
      return;
    }
    child = null;
    gen = null;
    resuming = false;
    hold = null;
    clearTimer();
    moveServerCalls(g);
    releaseUpdates(g);
    Object.keys(unsure).forEach(function (content) {
      if (unsure[content].gen === g && unsure[content].message === null) lose(content);
    });
    if (stopping) {
      stopping = false;
      if (!clientEnded && !signalled) Object.keys(clientCalls).forEach(calls.lost);
      clientCalls = {};
      inFlightToolsList = {};
      if (g.retired) handoff = { unknown: "restore_timeout" };
      options.compact();
      if (clientEnded) return finish(code || 0);
      if (signalled) return finish(code === null || code === undefined ? 1 : code);
      var replaced = replacing;
      replacing = false;
      if (queue.length > 0 || replaced) ensureChild();
      return;
    }
    // A child that ended by itself or by a crash: the host keeps its tools. Calls it never answered get an error the host can retry, and the next message starts a new child, as after an idle stop.
    var reason = signal ? "ended on " + signal : "exited with code " + code;
    var hasToolsList = checkingList || Object.keys(inFlightToolsList).length > 0;
    if (!clientEnded && !signalled && (!g.answered || hasToolsList || notUpYet()) && options.onChildStartupFailed && options.onChildStartupFailed(reason)) {
      if (!initAnswered) {
        clientCalls = {};
        inFlightToolsList = {};
        queue = pendingInitial.slice();
      } else {
        requeueToolsList();
        failLostCalls(reason);
      }
      ensureChild(!initAnswered);
      return;
    }
    // On a busy machine a server can take longer than QUICK_CRASH_MS to fail its start, so one that was never up counts however long it took.
    quickCrashes = notUpYet() || options.now() - startedAt < QUICK_CRASH_MS ? quickCrashes + 1 : 1;
    if (!initAnswered) {
      clientCalls = {};
      inFlightToolsList = {};
      queue = pendingInitial.slice();
    } else {
      requeueToolsList();
    }
    if (clientEnded || signalled || quickCrashes >= MAX_QUICK_CRASHES) {
      if (!clientEnded && !signalled && options.onStartupFailure && (!initAnswered || notUpYet() || queue.some(function (entry) { return isListCheck(entry) || (entry.message !== null && entry.message.method === "tools/list"); }))) {
        failLostCalls(reason);
        handoffToDegraded(options.onStartupFailure, reason, queue);
        return;
      }
      options.stderr.write("[desk-mcp] idle proxy: the server " + reason + (clientEnded || signalled ? "\n" : " " + quickCrashes + " times in a row; not restarting it\n"));
      if (!clientEnded && !signalled) calls.allLost();
      return finish(code === null || code === undefined ? 1 : code);
    }
    // A caller was told this server is kept for its next try, so the start it waits for begins again now (#4474).
    var forOwed = !restartedForOwed && (g.stalled || g.keepUntil > options.now());
    options.stderr.write("[desk-mcp] idle proxy: the server " + reason + (forOwed ? "; restarting it for a call that was turned away\n" : "; it restarts on the next message\n"));
    if (g.sawToolCall || g.carried) handoff = { unknown: "server_crashed" };
    failLostCalls(reason);
    if (forOwed) {
      restartedForOwed = true;
      // index.js starts its admission once it has answered a tool list.
      checkingList = true;
    }
    if (queue.length > 0 || forOwed) ensureChild();
  }

  function ensureChild(isInitial) {
    isInitial = isInitial || notUpYet();
    var error = start(Boolean(isInitial));
    if (error !== null) {
      if (isInitial && options.onSpawnError) {
        handoffToDegraded(options.onSpawnError, error, unanswered());
        return;
      }
      options.stderr.write("[desk-mcp] idle proxy: could not start the server: " + String(error) + "\n");
      finish(1);
    }
  }

  function fromChild(g, line) {
    // Only the server now running may speak to the host: a generation that ended, crashed or was retired has had its calls answered or failed already.
    if (line === "" || g.retired || g !== gen) return;
    touch();
    var message = parse(line);
    if (message !== null && hasId(message)) {
      if (message.method === undefined) g.answered = true;
      if (message.id === RESUME_ID && resuming && hold === null && g === gen) {
        if (initialized !== null) writeToChild(initialized);
        if (logLevel !== null) writeToChild(logLevel);
        // The host has its list already, but index.js starts its admission once it has answered one.
        if (notUpYet()) writeToChild(JSON.stringify({ jsonrpc: "2.0", id: LIST_ID, method: "tools/list" }));
        beginHold();
        return;
      }
      if (message.id === LIST_ID && message.method === undefined && (notUpYet() || checkingList)) {
        everUp = true;
        checkingList = false;
        // The server can be a newer Desk than this copy, with tools the host was not told about.
        if (message.result && message.result.tools && JSON.stringify(message.result.tools) !== JSON.stringify(toldTools)) {
          toldTools = message.result.tools;
          if (initialized !== null) toClient(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
        }
        return;
      }
      if (message.method !== undefined) {
        track(serverCalls, message.id);
        serverGens[JSON.stringify(message.id)] = g;
      } else {
        var key = JSON.stringify(message.id);
        var update = updates[key];
        if (update && update.gen === g) {
          dropUpdate(key);
          if (g.lateSaves !== null && settles(message)) endDoubt(update);
          sendIpc(g, { op: "update-answer", key: update.key, heard: g.lateSaves === null ? takeAnswer(update, message) : !update.unread });
        } else {
          update = null;
        }
        delete clientCalls[key];
        calls.answered(message);
        if (inFlightToolsList[key] && message.result && message.result.tools) toldTools = message.result.tools;
        delete inFlightToolsList[key];
        if (!initAnswered) {
          if (initRequestId !== null && key === initRequestId) {
            initAnswered = true;
            pendingInitial = [];
          } else {
            pendingInitial = pendingInitial.filter(function (entry) {
              return entry.idKey !== key;
            });
          }
        }
      }
    }
    if (!update || !update.answered) toClient(line);
    replaceStalled(g);
  }

  // Answers the host for a first server that is not up yet. Returns whether the message is dealt with.
  function answerFirst(line, message) {
    if (!notUpYet() || message === null) return false;
    function reply(result) {
      toClient(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: result }));
      return true;
    }
    if (message.method === "server/discover" && hasId(message)) {
      // Copilot opens with this and sends `initialize` once it is refused, both within its 60 seconds. The refusal is index.js's own.
      toClient(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found: server/discover" } }));
      return true;
    }
    if (message.method === "initialize" && hasId(message) && initRequest === null && child === null) {
      initRequest = line;
      initAnswered = true;
      launchAfter(LIST_WAIT_MS);
      return reply(handshakeResult(message, front.version));
    }
    if (!initAnswered) {
      // A host that opens with anything else gets every answer from the server.
      front = null;
      return false;
    }
    if (message.method === "ping" && hasId(message)) return reply({});
    if (message.method === "tools/list" && hasId(message)) {
      if (child === null) launchAfter(0);
      return reply({ tools: front.tools });
    }
    if (message.method === "notifications/initialized" && (child === null || stopping || resuming)) {
      // The next server gets it with the replayed handshake.
      initialized = line;
      return true;
    }
    return false;
  }

  function watchUpdate(entry) {
    var key = JSON.stringify(entry.message.id);
    dropUpdate(key);
    var update = { id: entry.message.id, tool: entry.message.params.name, content: lateAnswer.contentKey(entry.message.params.arguments, entry.message.params.name), guard: lateAnswer.guardKey(entry.message.params.arguments), repeatable: lateAnswer.repeatable(entry.message.params.arguments, entry.message.params.name), doubt: null, entry: entry, timer: null, early: null, gen: null, key: null, progress: null, unread: false, answered: false, earlier: null };
    update.timer = options.setTimer(function () {
      update.timer = null;
      answerLate(update);
    }, UPDATE_WAIT_MS);
    update.early = options.setTimer(function () {
      update.early = null;
      answerWritten(update);
    }, WRITTEN_WAIT_MS);
    updates[key] = update;
    return update;
  }

  function stopTimers(update) {
    if (update.timer !== null) options.clearTimer(update.timer);
    if (update.early !== null) options.clearTimer(update.early);
    update.timer = update.early = null;
  }

  // Past WRITTEN_WAIT_MS, a call whose text is all in its files needs to wait no longer. The commit goes on behind the answer.
  function answerWritten(update) {
    if (update.early !== null || update.timer === null || update.progress === null || !update.progress.written) return;
    stopTimers(update);
    endDoubt(update);
    update.answered = true;
    update.unread = true;
    answerUpdate(update.id, lateAnswer.written(update.tool));
  }

  function dropUpdate(key) {
    if (updates[key]) stopTimers(updates[key]);
    delete updates[key];
  }

  function dropUpdates() {
    Object.keys(updates).forEach(dropUpdate);
  }

  // The server `g` has left. A call from before the handshake is sent again to the next one; of the rest, only those still owed an answer are kept, for failLostCalls.
  function releaseUpdates(g) {
    Object.keys(updates).forEach(function (key) {
      var update = updates[key];
      if (update.gen !== g) return;
      if (!initAnswered && !update.answered) {
        update.gen = null;
        update.progress = null;
      } else if (!initAnswered || stopping || clientCalls[key] === undefined) {
        dropUpdate(key);
      }
    });
  }

  // Tries to stop a call that has not begun to write. True when it never will; false when it has begun, or when that can't be known.
  function stopUpdate(update) {
    try {
      return lateAnswer.claim(update.gen.lateSaves, update.key, { v: 1, at: Date.now(), stopped: true });
    } catch (error) {
      return false;
    }
  }

  function answerUpdate(id, answer) {
    var message = { jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: JSON.stringify(answer) }], isError: answer.status !== "saving" && answer.status !== "saved" } };
    calls.answered(message);
    toClient(JSON.stringify(message));
  }

  // Once answered or cancelled, a call is never sent to another server.
  function withdraw(id) {
    var key = JSON.stringify(id);
    function others(entry) {
      return entry.message === null || entry.message.method === undefined || JSON.stringify(entry.message.id) !== key;
    }
    queue = queue.filter(others);
    pendingInitial = pendingInitial.filter(others);
  }

  function waitingFor(earlier) {
    return Object.keys(updates).map(function (key) { return updates[key]; }).filter(function (update) { return update.earlier === earlier; });
  }

  function keepUnsure(update, fields) {
    unsure[update.content] = { gen: update.gen, guard: update.guard, message: fields.message || null, gone: false, asked: fields.asked === true, at: options.now() };
  }

  // The answer to an earlier call won't come: says so to whoever asked for it, or to the next that does.
  function lose(content) {
    var earlier = unsure[content];
    earlier.gone = true;
    waitingFor(earlier).forEach(function (update) {
      dropUpdate(JSON.stringify(update.id));
      answerUpdate(update.id, lateAnswer.cannotTell(false, update.tool, update.repeatable));
    });
  }

  function passOn(message, id) {
    var copy = JSON.parse(JSON.stringify(message));
    copy.id = id;
    calls.answered(copy);
    if (copy.result && copy.result.content) copy.result.content.push({ type: "text", text: "This is the answer to the same call sent earlier. Desk did not run it twice." });
    toClient(JSON.stringify(copy));
  }

  function statusOf(message) {
    try {
      return JSON.parse(message.result.content[0].text).status;
    } catch (error) {
      return null;
    }
  }

  // Whether this answer ends the doubt about an earlier same call: it saved, or its server has a record of it.
  function settles(message) {
    return Boolean(message.result) && message.result.isError !== true && statusOf(message) !== "not_saved";
  }

  function endDoubt(update) {
    if (update.doubt !== null && unsure[update.content] === update.doubt) delete unsure[update.content];
  }

  // The answer of a server without records. It goes to the calls that asked again, or is kept for the next. Returns whether a caller got it.
  function takeAnswer(update, message) {
    var earlier = unsure[update.content];
    var waiting = earlier ? waitingFor(earlier) : [];
    var status = statusOf(message);
    delete unsure[update.content];
    waiting.forEach(function (other) {
      dropUpdate(JSON.stringify(other.id));
      passOn(message, other.id);
    });
    if (status === "saving") keepUnsure(update, { asked: true });
    else if (update.unread && waiting.length === 0 && status !== "not_saved") keepUnsure(update, { message: message });
    if (update.doubt !== null && !settles(message)) unsure[update.content] = update.doubt;
    return !update.unread || waiting.length > 0;
  }

  // Answers the same call sent again from what is known of the first, or lets it wait for that. False when it goes to the server like any other.
  function answerFromEarlier(update) {
    var earlier = unsure[update.content];
    if (!earlier || update.repeatable) return false;
    if (options.now() - earlier.at > UNSURE_MS) {
      delete unsure[update.content];
      return false;
    }
    if (earlier.message === null && !earlier.gone) {
      if (earlier.asked) return false;
      withdraw(update.id);
      update.earlier = earlier;
      return true;
    }
    // Its sender has read the card since, and says at which revision.
    if (earlier.message === null && update.guard !== "" && update.guard !== earlier.guard) {
      // The doubt stays until this call is known to have saved or to have a record.
      update.doubt = earlier;
      return false;
    }
    withdraw(update.id);
    dropUpdate(JSON.stringify(update.id));
    if (earlier.message !== null) {
      delete unsure[update.content];
      passOn(earlier.message, update.id);
    } else answerUpdate(update.id, lateAnswer.cannotTell(false, update.tool, update.repeatable));
    return true;
  }

  function cancelUpdate(update) {
    if (!update) return;
    withdraw(update.id);
    if (update.gen === null) return dropUpdate(JSON.stringify(update.id));
    stopTimers(update);
    update.unread = true;
    if (update.gen.lateSaves !== null) return stopUpdate(update);
    // A server sends no answer to a cancelled call.
    if (!unsure[update.content]) keepUnsure(update, {});
    lose(update.content);
  }

  // The time is up for a task_update: says whether it was saved.
  function answerLate(update) {
    var seconds = UPDATE_WAIT_MS / 1000;
    withdraw(update.id);
    if (update.earlier !== null) {
      dropUpdate(JSON.stringify(update.id));
      return answerUpdate(update.id, lateAnswer.cannotTell(true, update.tool, update.repeatable));
    }
    if (update.gen === null) {
      dropUpdate(JSON.stringify(update.id));
      // The start goes on for the next try, even if that comes after the idle time.
      if (gen !== null && !stopping) gen.keepUntil = Math.max(gen.keepUntil, options.now() + STARTING_KEEP_MS);
      return answerUpdate(update.id, lateAnswer.notSaved(seconds, "the Desk server to start", update.tool));
    }
    // The server goes on with the call, so it stays in clientCalls and the server is not ended as idle.
    update.answered = true;
    update.unread = true;
    if (update.gen.lateSaves === null) {
      if (!unsure[update.content] || update.doubt !== null) keepUnsure(update, {});
      return answerUpdate(update.id, lateAnswer.cannotTell(true, update.tool, update.repeatable));
    }
    var progress = update.progress || { waiting_on: "the Desk server, which is busy with something else", saved: null };
    if (stopUpdate(update)) return answerUpdate(update.id, lateAnswer.notSaved(seconds, progress.waiting_on, update.tool));
    // It has begun, so its server has a record of it.
    endDoubt(update);
    answerUpdate(update.id, lateAnswer.saving(seconds, progress.waiting_on, progress.saved, update.tool));
  }

  function fromClient(line) {
    if (line === "") return;
    touch();
    restartedForOwed = false;
    var message = parse(line);
    if (answerFirst(line, message)) return;
    if (!initAnswered) {
      pendingInitial.push({
        line: line,
        message: message,
        idKey: message !== null && hasId(message) ? JSON.stringify(message.id) : null
      });
    }
    if (message !== null) {
      if (message.method === "initialize" && hasId(message)) {
        initRequest = line;
        initRequestId = JSON.stringify(message.id);
        initialized = null;
      } else if (message.method === "notifications/initialized") {
        initialized = line;
      } else if (message.method === "tools/call" && hasId(message)) {
        calls.started(message);
      } else if (message.method === "logging/setLevel") {
        logLevel = line;
      } else if (message.method === "notifications/cancelled" && message.params && message.params.requestId !== undefined) {
        var cancelKey = JSON.stringify(message.params.requestId);
        delete clientCalls[cancelKey];
        calls.cancelled(message.params);
        cancelUpdate(updates[cancelKey]);
        delete inFlightToolsList[cancelKey];
      }
      if (hasId(message) && message.method === undefined) {
        // The host's answer to a request the server made belongs to that server alone: it is sent at once, even while the host's other messages are held, and never to another server.
        var key = JSON.stringify(message.id);
        if (serverGens[key] !== undefined && serverGens[key] === gen && !gen.stdinEnded && child !== null) {
          delete serverCalls[key];
          delete serverGens[key];
          writeToChild(line);
          return;
        }
        if (retiredServerIds[key]) {
          delete retiredServerIds[key];
          return;
        }
        delete serverCalls[key];
        delete serverGens[key];
      }
    }
    if (message !== null && hasId(message) && message.method === "tools/call" && message.params && lateAnswer.savesLate(message.params.name)) {
      var update = watchUpdate({ line: line, message: message });
      if (answerFromEarlier(update)) return;
    }
    if (child === null || stopping || resuming) {
      if (!answerKnownList(message)) queue.push({ line: line, message: message, at: options.now() });
      if (child === null) ensureChild();
      return;
    }
    forward({ line: line, message: message });
    armIdle(options.idleMs);
  }

  function onClientEnd() {
    clientEnded = true;
    clearTimer(stopping);
    if (child === null || gen.left) return finish(0);
    if (!stopping) return stop();
    endStdin(gen);
  }

  function begin() {
    var initialError = front === null ? start(true) : null;
    if (initialError !== null) return initialError;
    function onData(chunk) {
      buffered += chunk;
      var newline = buffered.indexOf("\n");
      while (newline !== -1) {
        var line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        fromClient(line);
        newline = buffered.indexOf("\n");
      }
    }
    function onEnd() {
      var line = buffered;
      buffered = "";
      fromClient(line);
      // A host that sent its calls and closed its stream still gets them answered: the server is ended once it has them, or when it is not ready in time.
      if (notUpYet() && resuming && queue.length > 0) {
        clientEnded = true;
        clearTimer();
        launchTimer = options.setTimer(stop, STOP_GRACE_MS);
        return;
      }
      onClientEnd();
    }
    options.stdin.setEncoding("utf8");
    options.stdin.on("data", onData);
    options.stdin.on("end", onEnd);
    options.stdin.on("error", onClientEnd);
    // A host that is gone cannot be answered: end like a closed stdin rather than keep a server alive with no client.
    if (options.stdout.on) options.stdout.on("error", onClientEnd);
    if (options.watchParent) options.watchParent(onClientEnd);
    var signalHandlers = {};
    FORWARDED_SIGNALS.forEach(function (signal) {
      signalHandlers[signal] = function () {
        signalled = true;
        if (child !== null && !gen.left) return child.kill(signal);
        // Stop listening first, so the re-raised signal takes its default action and ends the proxy instead of coming
        // back to this listener, which would raise it again forever.
        FORWARDED_SIGNALS.forEach(function (name) {
          options.signals.removeListener(name, signalHandlers[name]);
        });
        options.kill(process.pid, signal);
      };
      options.signals.on(signal, signalHandlers[signal]);
    });
    detachListeners = function () {
      options.stdin.removeListener("data", onData);
      options.stdin.removeListener("end", onEnd);
      options.stdin.removeListener("error", onClientEnd);
      if (options.stdout.removeListener) options.stdout.removeListener("error", onClientEnd);
      FORWARDED_SIGNALS.forEach(function (name) {
        options.signals.removeListener(name, signalHandlers[name]);
      });
    };
    options.stdin.resume();
    return null;
  }

  return {
    begin: begin,
    // Tests: whether a server is running right now.
    running: function () {
      return child !== null;
    }
  };
}

/* istanbul ignore next -- the process's own streams, timers and spawn; every test injects its own */
function hostDefaults() {
  return {
    env: process.env,
    spawn: childProcess.spawn,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    now: Date.now,
    setTimer: setTimeout,
    clearTimer: clearTimeout,
    exit: process.exit,
    signals: process,
    kill: process.kill,
    // Calls `gone` once when the process that started this proxy has ended: its pid changed or it no longer exists. The timer never keeps the process alive.
    watchParent: function (gone) {
      var initial = process.ppid;
      if (!(initial > 1)) return;
      var timer = setInterval(function () {
        var alive = true;
        try {
          process.kill(initial, 0);
        } catch (error) {
          alive = error && error.code === "EPERM";
        }
        if (process.ppid !== initial || !alive) {
          clearInterval(timer);
          gone();
        }
      }, PARENT_CHECK_MS);
      if (timer.unref) timer.unref();
    },
    // The process's heap can sit at tens of MB of garbage from its own startup and traffic; a collection after a server ends brings it back to the baseline.
    compact: function () {
      try {
        v8.setFlagsFromString("--expose-gc");
        vm.runInNewContext("gc")();
      } catch (error) {
        // Not collecting only leaves the memory for later.
      }
    }
  };
}

// Runs the proxy for bootstrap.cjs: `error` is what kept the first server from starting, or null. `node` and `fallbackNode` can come later, from `chooseNode()` when the first server starts, because finding them can run other Nodes. Options left undefined are the process's own.
function runIdleProxy(o) {
  var defaults = hostDefaults();
  function pick(name) {
    return o[name] !== undefined ? o[name] : defaults[name];
  }
  var env = pick("env");
  var spawn = pick("spawn");
  var stderr = pick("stderr");
  var failedRoots = {};
  var lastNewestRoot = null;
  var usingFallbackNode = false;
  var runningIndex = o.indexFile;
  var runningNode = process.execPath;
  var node = o.node;
  var fallbackNode = o.fallbackNode;
  var proxy = createIdleProxy({
    recordCall: callOutcomes.createRecorder({
      env: env,
      now: pick("now"),
      launch: o.launchFiler,
      runs: function () {
        return { node: runningNode, mcpRoot: path.dirname(runningIndex) };
      }
    }),
    makeToken: function () {
      return crypto.randomBytes(16).toString("hex");
    },
    front: o.front,
    launchChild: function (token, binding, stalls, owed) {
      lastNewestRoot = null;
      if (node === undefined) {
        var chosen = o.chooseNode();
        node = chosen.node;
        fallbackNode = chosen.fallbackNode;
      }
      var childEnv = Object.assign({}, env);
      childEnv.DESK_FOCUS_HANDOFF_TOKEN = token;
      childEnv.DESK_MCP_LAUNCH_BINDING = binding;
      childEnv.DESK_MCP_STALLS = String(stalls);
      childEnv.DESK_MCP_ANSWERS = "1";
      if (owed) childEnv.DESK_MCP_OWED = JSON.stringify(owed);
      // The child's parent is this proxy, not the host: the host's own pid is what "other sessions" must leave out.
      if (!childEnv.DESK_SESSION_HOST_PID) childEnv.DESK_SESSION_HOST_PID = String(process.ppid);
      // On Linux, glibc keeps a separate heap for every thread and rarely gives freed memory back, so a server that has started holds tens of MB it no longer uses. One heap that returns what is freed; other systems ignore these. The push worker inherits them.
      if (!childEnv.MALLOC_ARENA_MAX) childEnv.MALLOC_ARENA_MAX = "1";
      if (!childEnv.MALLOC_TRIM_THRESHOLD_) childEnv.MALLOC_TRIM_THRESHOLD_ = "131072";
      var indexFile = o.indexFile;
      // Each new server runs the newest compatible installed Desk, so an idle session moves to the current Desk on its next message; no choice, or a failing one, keeps the copy this proxy came from.
      var newest = null;
      try {
        newest = typeof o.chooseIndex === "function" ? o.chooseIndex(failedRoots, usingFallbackNode) : null;
      } catch (error) {
        newest = null;
      }
      if (newest && !failedRoots[newest.pluginRoot]) {
        lastNewestRoot = newest.pluginRoot;
        var ownRoot = path.dirname(path.dirname(o.indexFile));
        // A root the host set that no longer exists (a pruned version) is replaced too.
        if (!childEnv.DESK_PLUGIN_ROOT || childEnv.DESK_PLUGIN_ROOT === ownRoot || !o.exists(childEnv.DESK_PLUGIN_ROOT)) childEnv.DESK_PLUGIN_ROOT = newest.pluginRoot;
        indexFile = newest.indexFile;
        stderr.write("[desk-mcp] idle proxy: running Desk " + newest.version + " from " + newest.pluginRoot + "\n");
      }
      runningIndex = indexFile;
      var nodePath = usingFallbackNode ? fallbackNode : node;
      // V8 lets short-lived objects fill 48 MB before it collects them, and a server that goes quiet after its start never gives that back. 4 MB spaces cost a start nothing measurable.
      runningNode = nodePath;
      return spawn(nodePath, ["--max-semi-space-size=4", indexFile].concat(o.args), { stdio: ["pipe", "pipe", "inherit", "ipc"], env: childEnv, windowsHide: true });
    },
    onChildStartupFailed: function (reason) {
      if (lastNewestRoot !== null) {
        failedRoots[lastNewestRoot] = true;
        stderr.write("[desk-mcp] idle proxy: newer Desk copy at " + lastNewestRoot + " failed (" + reason + "); falling back to bundled copy\n");
        return true;
      }
      if (!usingFallbackNode && fallbackNode) {
        usingFallbackNode = true;
        stderr.write("[desk-mcp] idle proxy: selected Node " + node + " failed (" + reason + "); falling back to " + fallbackNode + "\n");
        return true;
      }
      return false;
    },
    stdin: pick("stdin"),
    stdout: pick("stdout"),
    stderr: stderr,
    idleMs: o.idleMs,
    now: pick("now"),
    setTimer: pick("setTimer"),
    clearTimer: pick("clearTimer"),
    exit: pick("exit"),
    signals: pick("signals"),
    kill: pick("kill"),
    compact: pick("compact"),
    watchParent: pick("watchParent"),
    onSpawnError: o.onSpawnError,
    onStartupFailure: o.onStartupFailure
  });
  return { proxy: proxy, error: proxy.begin() };
}

module.exports = {
  DEFAULT_IDLE_MS: DEFAULT_IDLE_MS,
  createIdleProxy: createIdleProxy,
  handshakeResult: handshakeResult,
  idleMs: idleMs,
  runIdleProxy: runIdleProxy
};
