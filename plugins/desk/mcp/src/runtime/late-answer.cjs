// What the idle proxy (idle-proxy.cjs) and the server share so a late task_update is never told something untrue.
//
// Each call has one file, `<key>.json`, that only one side can create: the server before its first write, or the proxy when the time is up. If the proxy has it, the server refuses to write. If the server has it, the proxy says the save has begun.
//
// The proxy loads this before any Node check, so it uses ES5 syntax and built-ins only.

"use strict";

var crypto = require("crypto");
var fs = require("fs");
var path = require("path");

// `token` is one server's own, so a later server never meets this call's file.
function updateKey(token, id) {
  return crypto.createHash("sha256").update(token + "\n" + JSON.stringify(id)).digest("hex").slice(0, 32);
}

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.keys(value).sort().map(function (name) {
    return [name, sorted(value[name])];
  });
}

/** The same for a call and for the same call sent again. The revision guards are left out, since a caller may read the card in between. */
function contentKey(args) {
  var content = {};
  Object.keys(args || {}).forEach(function (name) {
    if (name !== "expected_hash" && name !== "expected_mtime") content[name] = args[name];
  });
  return crypto.createHash("sha256").update(JSON.stringify(sorted(content))).digest("hex").slice(0, 32);
}

function callFile(dir, key) {
  return path.join(dir, key + ".json");
}

/** Creates the call's file. False when the other side already has; any other failure throws. */
function claim(dir, key, content) {
  try {
    fs.writeFileSync(callFile(dir, key), JSON.stringify(content), { flag: "wx" });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

function notSaved(seconds, waitingOn) {
  return {
    status: "not_saved", tool: "task_update", waiting_on: waitingOn,
    summary: "task_update: Send exactly this call again: this one wrote nothing and will not write later. Desk stopped it after " + seconds + " seconds, waiting on " + waitingOn + "."
  };
}

/** `saved` names each part the call writes and whether it was written; null when that can't be told. */
function saving(seconds, waitingOn, saved) {
  var answer = { status: "saving", tool: "task_update" };
  if (saved) answer.saved = saved;
  answer.waiting_on = waitingOn;
  answer.summary = "task_update: Send exactly this call again to finish: Desk treats it as this same save and never writes it twice. It stopped waiting after " + seconds + " seconds, on " + waitingOn + ", and the save carries on while its server runs. " +
    (saved ? "`saved` says what was written by then." : "Desk can't tell yet what was written.");
  return answer;
}

/** For a call whose server can't say what it wrote. `running` when its answer may still come. */
function cannotTell(running) {
  return {
    status: "unknown", tool: "task_update",
    summary: running
      ? "task_update: Send exactly this call again to get its answer. Desk can't tell yet whether it was saved, and won't run it a second time while it waits."
      : "task_update: Read the card and its log.md, then send only what is missing. Desk lost this call's answer, so it can't tell what was written."
  };
}

module.exports = { callFile: callFile, cannotTell: cannotTell, claim: claim, contentKey: contentKey, notSaved: notSaved, saving: saving, updateKey: updateKey };
