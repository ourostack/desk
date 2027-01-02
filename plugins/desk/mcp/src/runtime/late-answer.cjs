// What the idle proxy (idle-proxy.cjs) and the server share so the caller of a late save (a task_update or a desk_save) is never told something untrue.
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

/** The tools that say within a minute whether they saved. */
function savesLate(tool) {
  return tool === "task_update" || tool === "desk_save";
}

/** The same for a call and for the same call sent again. The revision guards are left out, since a caller may read the card in between. */
function contentKey(args, tool) {
  var content = tool === "desk_save" ? { "": tool } : {};
  Object.keys(args || {}).forEach(function (name) {
    if (name !== "expected_hash" && name !== "expected_mtime") content[name] = args[name];
  });
  return crypto.createHash("sha256").update(JSON.stringify(sorted(content))).digest("hex").slice(0, 32);
}

/** The revision the call expects, or "" for none. A call that expects another one than the earlier same call did comes from someone who has read the file since. */
function guardKey(args) {
  var guards = [args && args.expected_hash, args && args.expected_mtime].map(function (value) { return value === undefined ? null : value; });
  return guards[0] === null && guards[1] === null ? "" : JSON.stringify(guards);
}

/** A desk_save without `files` writes no text, so running it again can only commit what is missing. */
function repeatable(args, tool) {
  return tool === "desk_save" && !(args && args.files);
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

function notSaved(seconds, waitingOn, tool) {
  return {
    status: "not_saved", tool: tool || "task_update", waiting_on: waitingOn,
    summary: (tool || "task_update") + ": Send exactly this call again: this one wrote nothing and will not write later. Desk stopped it after " + seconds + " seconds, waiting on " + waitingOn + "."
  };
}

/** `saved` names each part the call writes and whether it was written; null when that can't be told. */
function saving(seconds, waitingOn, saved, tool) {
  var answer = { status: "saving", tool: tool || "task_update" };
  if (saved) answer.saved = saved;
  answer.waiting_on = waitingOn;
  answer.summary = (tool === "desk_save" ? "desk_save: Send exactly this call again to learn whether it is saved: it waits for this one, commits only what is still missing, and never replaces text somebody wrote since."
    : "task_update: Send exactly this call again to finish: Desk treats it as this same save and never writes it twice.") + " It stopped waiting after " + seconds + " seconds, on " + waitingOn + ", and the save carries on while its server runs. " +
    (saved ? "`saved` says what was written by then." : "Desk can't tell yet what was written.");
  return answer;
}

/** All of the call's text is in its files, and only the commit and what follows it are still going. */
function written(tool) {
  return {
    status: "saved", tool: tool,
    summary: tool + ": Carry on: the text is in its files on this computer. Its commit is still going, so this doesn't say that it is in Git yet. Send exactly this call again for the final answer: the text is never written twice."
  };
}

/** For a call whose server can't say what it wrote. `running` when its answer may still come. */
function cannotTell(running, tool, again) {
  if (again) return { status: "unknown", tool: tool, summary: tool + ": Send exactly this call again: it writes no text, so it only commits what is still missing. Desk can't tell whether the first one did." };
  if (tool === "desk_save") {
    return {
      status: "unknown", tool: tool,
      summary: running
        ? "desk_save: Send exactly this call again to get its answer. Desk can't tell yet whether it was saved, and won't run it a second time while it waits."
        : "desk_save: Read the files, then send what is missing with each file's hash as expected_hash, or with another `message` for a file that isn't there. Desk lost this call's answer, so it can't tell what was written and won't run exactly this call again here."
    };
  }
  return {
    status: "unknown", tool: "task_update",
    summary: running
      ? "task_update: Send exactly this call again to get its answer. Desk can't tell yet whether it was saved, and won't run it a second time while it waits."
      : "task_update: Read the card and its log.md, then send only what is missing. If that is all of it, add the card's hash as expected_hash: Desk lost this call's answer, so it won't run exactly this call again here."
  };
}

module.exports = { callFile: callFile, cannotTell: cannotTell, claim: claim, contentKey: contentKey, guardKey: guardKey, notSaved: notSaved, repeatable: repeatable, saving: saving, savesLate: savesLate, updateKey: updateKey, written: written };
