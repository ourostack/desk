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

/** Remembers that the caller may never have read this call's real answer. */
function markLate(dir, key) {
  fs.writeFileSync(path.join(dir, key + ".late"), "");
}

function notSaved(seconds, waitingOn) {
  return {
    status: "not_saved", tool: "task_update", waiting_on: waitingOn,
    summary: "task_update: Send the call again: this call wrote nothing and will not write later. Desk stopped it after " + seconds + " seconds, waiting on " + waitingOn + "."
  };
}

/** `saved` names each part the call writes and whether it was written; null when that can't be told. */
function saving(seconds, waitingOn, saved) {
  var answer = { status: "saving", tool: "task_update" };
  if (saved) answer.saved = saved;
  answer.waiting_on = waitingOn;
  answer.summary = "task_update: Send this same call again to finish: Desk leaves out log, note and body_append text that is already saved. It stopped waiting after " + seconds + " seconds, on " + waitingOn + ", and the call carries on while its server runs. " +
    (saved ? "`saved` says what was written by then. If `saved.card` is true, read the card before sending `correct` or `expected_hash` again." : "Desk can't tell yet what was written, so read the card before sending `correct` or `expected_hash` again.");
  return answer;
}

module.exports = { callFile: callFile, claim: claim, markLate: markLate, notSaved: notSaved, saving: saving, updateKey: updateKey };
