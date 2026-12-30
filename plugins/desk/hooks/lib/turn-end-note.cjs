"use strict";

// What the turn-end gate has to say reaches the agent with its next prompt: neither host can show an agent anything after its turn
// has ended without starting the turn again. The gate's hook leaves the note here, and the prompt hook hands it over once.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const MAX_BYTES = 64 * 1024;
const SESSION_ID = /^(?!\.+$)[\w.-]{1,128}$/u;

function noteFile(env, session) {
  if (typeof session !== "string" || !SESSION_ID.test(session)) return null;
  const base = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(env.HOME || os.homedir(), ".local", "state");
  return path.join(base, "ouroboros-skills", "desk", "turn-end-notes", `${session}.json`);
}

// What the file holds goes to the agent, so only a small, plain file nobody else can write is read.
function read(file) {
  const none = { note: null, told: [], after: 0, wait: null, waitTold: null };
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > MAX_BYTES || (process.platform !== "win32" && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))) return none;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return { note: typeof value?.note === "string" ? value.note : null, told: Array.isArray(value?.told) ? value.told : [], after: Number.isFinite(value?.after) ? value.after : 0,
      wait: typeof value?.wait?.key === "string" && typeof value.wait.text === "string" ? { key: value.wait.key, text: value.wait.text } : null, waitTold: typeof value?.waitTold === "string" ? value.waitTold : null };
  } catch { return none; }
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}`;
  fs.writeFileSync(draft, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(draft, file);
}

/** Makes `note` the one the session's next prompt carries, or with null, leaves none. With `once`, a note of that kind is left only the first time in a session.
 *  `wait` is what to say about the session's recorded wait, as { key, text }: it stays until a prompt has carried it, and is never said twice for one key. Null drops it, and leaving it out keeps what is there.
 *  A check runs in the background and can finish late, so a turn that ended (`endedAt`) before a later turn's end, or before the prompt that followed it, changes nothing. */
function setNote(env, session, note, { once = null, endedAt = Date.now(), wait } = {}) {
  const file = noteFile(env, session);
  if (file === null) return;
  const before = read(file);
  const next = once !== null && before.told.includes(once) ? null : note;
  if (endedAt < before.after) return;
  const keep = wait === undefined ? before.wait : wait?.key === before.waitTold ? null : wait;
  try { write(file, { note: next, wait: keep, waitTold: before.waitTold, after: endedAt, told: next === null || once === null ? before.told : [...before.told, once] }); } catch { /* A note is never worth a failed turn end. */ }
}

/** Returns the note left for this session and clears it, or null. Either way it records when, so a check still running can't leave a note about a turn before this prompt. */
function takeNote(env, session) {
  const file = noteFile(env, session);
  if (file === null) return null;
  const { note, told, wait, waitTold } = read(file);
  // A note that can't be cleared would come back with every prompt, so it isn't shown.
  try { write(file, { note: null, after: Date.now(), told, wait: null, waitTold: wait?.key ?? waitTold }); return [note, wait?.text].filter(Boolean).join(" ") || null; } catch { return null; }
}

module.exports = { setNote, takeNote };
