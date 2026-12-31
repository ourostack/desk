"use strict";

// What the turn-end gate has to say reaches the agent with its next prompt: neither host can show an agent anything after its turn
// has ended without starting the turn again. The gate's hook leaves the note here, and the prompt hook hands it over once.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { claimTelling, isTold, wasCutOff } = require("../../mcp/src/runtime/given-once.cjs");
const MAX_BYTES = 64 * 1024;
const SESSION_ID = /^(?!\.+$)[\w.-]{1,128}$/u;

function noteFile(env, session) {
  if (typeof session !== "string" || !SESSION_ID.test(session)) return null;
  const base = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(env.HOME || os.homedir(), ".local", "state");
  return path.join(base, "ouroboros-skills", "desk", "turn-end-notes", `${session}.json`);
}

// Taken by the prompt hook that hands the note over. Each note has its own, because an older release's turn end leaves the last one there.
const claimOf = (file, { id }) => `${file}.${id}.given`;

// The claims of this session's earlier notes.
function clearClaims(file, current) {
  try {
    for (const name of fs.readdirSync(path.dirname(file))) {
      const claim = path.join(path.dirname(file), name);
      if (claim.startsWith(`${file}.`) && /\.\d+\.given/u.test(name) && !claim.startsWith(current)) fs.unlinkSync(claim);
    }
  } catch { /* They count for nothing where they are. */ }
}

// What the file holds goes to the agent, so only a small, plain file nobody else can write is read.
function read(file) {
  const none = { note: null, kind: null, told: [], after: 0, id: 0, wait: null, waitTold: null };
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > MAX_BYTES || (process.platform !== "win32" && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))) return none;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    const after = Number.isFinite(value?.after) ? value.after : 0;
    return { note: typeof value?.note === "string" ? value.note : null, kind: typeof value?.kind === "string" ? value.kind : null, told: Array.isArray(value?.told) ? value.told : [], after, id: Number.isFinite(value?.id) ? value.id : after,
      wait: typeof value?.wait?.key === "string" && typeof value.wait.text === "string" ? { key: value.wait.key, text: value.wait.text } : null, waitTold: typeof value?.waitTold === "string" ? value.waitTold : null };
  } catch { return none; }
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}`;
  fs.writeFileSync(draft, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(draft, file);
}

/** Makes `note` the one the session's next prompt carries, or with null, leaves none. With `once`, a note of that kind is left only the first time in a session, or again when the hook that handed it over was cut off.
 *  `wait` is what to say about the session's recorded wait, as { key, text }: it stays until a prompt has carried it, and is never said twice for one key. Null drops it, and leaving it out keeps what is there.
 *  A check runs in the background and can finish late, so a turn that ended (`endedAt`) before a later turn's end, or before the prompt that followed it, changes nothing. */
function setNote(env, session, note, { once = null, endedAt = Date.now(), wait } = {}) {
  const file = noteFile(env, session);
  if (file === null) return;
  const before = read(file);
  if (endedAt < before.after) return;
  const claim = claimOf(file, before);
  const told = before.kind !== null && wasCutOff(claim) ? before.told.filter((kind) => kind !== before.kind) : before.told;
  const next = once !== null && told.includes(once) ? null : note;
  const kind = next === null ? null : once;
  // One claim covers the note and the wait, because one prompt carries both.
  const carried = before.wait !== null && isTold(claim);
  const waitTold = carried ? before.wait.key : before.waitTold;
  const pending = wait === undefined ? (carried ? null : before.wait) : wait;
  try {
    write(file, { note: next, kind, wait: pending?.key === waitTold ? null : pending, waitTold, after: endedAt, told: kind === null ? told : [...told, kind] });
    fs.rmSync(claim, { force: true });
  } catch { /* A note is never worth a failed turn end. */ }
}

/** Returns the note left for this session, once, or null. With `hold`, a hook that is cut off leaves it for the next prompt. Either way it records when, so a check still running can't leave a note about a turn before this prompt. */
function takeNote(env, session, { hold = false } = {}) {
  const file = noteFile(env, session);
  if (file === null) return null;
  const left = read(file);
  try { write(file, { ...left, after: Date.now() }); } catch { return null; }
  const said = [left.note, left.wait?.text].filter(Boolean).join(" ");
  // A claim that can't be saved is refused, so the note never comes back with every prompt.
  if (!said || !claimTelling(claimOf(file, left), { hold })) return null;
  clearClaims(file, claimOf(file, left));
  return said;
}

module.exports = { setNote, takeNote };
