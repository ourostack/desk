"use strict";

// What the turn-end gate has to say reaches the agent with its next prompt: neither host can show an agent anything after its turn
// has ended without starting the turn again. The gate's hook leaves the note here, and the prompt hook hands it over once.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const SESSION_ID = /^(?!\.+$)[\w.-]{1,128}$/u;

function noteFile(env, session) {
  if (typeof session !== "string" || !SESSION_ID.test(session)) return null;
  const base = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(env.HOME || os.homedir(), ".local", "state");
  return path.join(base, "ouroboros-skills", "desk", "turn-end-notes", `${session}.json`);
}

function read(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return { note: typeof value?.note === "string" ? value.note : null, told: Array.isArray(value?.told) ? value.told : [] };
  } catch { return { note: null, told: [] }; }
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}`;
  fs.writeFileSync(draft, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(draft, file);
}

/** Leaves `note` for the session's next prompt. With `once`, a note of that kind is left only the first time in a session. Returns whether it was left. */
function leaveNote(env, session, note, { once = null } = {}) {
  const file = noteFile(env, session);
  if (file === null) return false;
  const { told } = read(file);
  if (once !== null && told.includes(once)) return false;
  try { write(file, { note, told: once === null ? told : [...told, once] }); return true; } catch { return false; }
}

/** Returns the note left for this session and clears it, or null. */
function takeNote(env, session) {
  const file = noteFile(env, session);
  if (file === null) return null;
  const { note, told } = read(file);
  if (note === null) return null;
  // A note that can't be cleared would come back with every prompt, so it isn't shown.
  try { write(file, { note: null, told }); return note; } catch { return null; }
}

module.exports = { leaveNote, takeNote };
