"use strict";

// What a session is told once has a claim file, created exclusively by whoever tells it, so two hooks that overlap can't both tell it.
// Copilot reads a hook's answer only once the hook has ended, and throws it away when it stops the hook at its limit. So a hook holds
// its claims: each names the hook's process until the hook has ended well, and is empty from then on. A claim whose hook is gone was
// never read, so the next one to ask takes it over with a claim of its own, `<file>.<the holder that is gone>`. No claim is ever
// rewritten to change hands, so a process stopped at any step, or a full disk, leaves the last whole claim in force. The one exception is
// a disk without hard links, where a process stopped while it creates a claim can leave an empty one.
// An empty file, which is all older releases leave, always counts as told.
// Hooks and the server share this. It is under mcp/src because the server runs from a copy of that folder without the hooks.
const fs = require("node:fs");
const path = require("node:path");

// Longer than any host lets a hook run, so another process that has since got the same id doesn't keep a claim held.
const HELD_MS = 60 * 1000;
const HELD = /^(\d+)-(\d+)$/u;
const FROM_NEWER_HOOK = 3;

const mine = new Map();
let settles = false;

// A hook that runs in place of an older copy's ends before that copy does, and the host reads the answer only when the copy ends too.
// The copy says it can hold the claims by giving its process id here (hooks/lib/current-release.cjs). A copy that has been stopped by now
// still holds them, so they are offered again. Nothing this process starts is that copy's hook.
const olderCopy = Number(process.env.DESK_HOOK_HOLDER) || null;
delete process.env.DESK_HOOK_HOLDER;

/** What one file holds: null when there is none, "" once told, otherwise the hook that holds it. One that can't be read counts as told. */
function read(file) {
  try { return fs.readFileSync(file, "utf8"); } catch (error) { return error.code === "ENOENT" ? null : ""; }
}

/** The claim in force: `files` from the first to the one that counts, and who holds it. */
function inForce(file) {
  const files = [file];
  let holder = read(file);
  while (HELD.test(holder ?? "")) {
    const next = `${file}.${holder}`;
    const after = files.includes(next) ? null : read(next);
    if (after === null) break;
    files.push(next);
    holder = after;
  }
  return { files, holder };
}

function running(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

function left(holder) {
  const held = HELD.exec(holder ?? "");
  return held !== null && (Math.abs(Date.now() - Number(held[2])) > HELD_MS || !running(Number(held[1])));
}

// The file appears whole or not at all where the disk has hard links, and only for one of several that create it.
function create(file, content) {
  const draft = `${file}.${process.pid}.new`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(draft, content, { mode: 0o600 });
    fs.linkSync(draft, file);
    return true;
  } catch (error) {
    return error.syscall === "link" && error.code !== "EEXIST" && createWithoutLinks(file, content);
  } finally {
    try { fs.unlinkSync(draft); } catch { /* It was never written. */ }
  }
}

// For a disk that has no hard links. A process stopped inside this write can leave an empty file, which counts as told.
function createWithoutLinks(file, content) {
  try { fs.writeFileSync(file, content, { flag: "wx", mode: 0o600 }); return true; } catch (error) {
    if (error.code !== "EEXIST") try { fs.unlinkSync(file); } catch { /* It was never made. */ }
    return false;
  }
}

function settle(claims) {
  for (const [file, holder] of claims) {
    try {
      const now = inForce(file);
      if (now.holder !== holder) continue;
      fs.truncateSync(file, 0);
      for (const extra of now.files.slice(1)) fs.unlinkSync(extra);
    } catch { /* A claim that stays held is offered again. */ }
  }
}

function hold(claims) {
  if (!settles) {
    settles = true;
    process.once("exit", (code) => {
      if (code !== 0) return;
      if (olderCopy === null) settle(mine);
      else try { fs.writeSync(FROM_NEWER_HOOK, JSON.stringify([...mine])); } catch { /* That copy is gone, so its claims are offered again. */ }
    });
  }
  for (const [file, holder] of claims) mine.set(file, holder);
}

/** Whether this was told, or is being told by a hook that is still running. */
function isTold(file) {
  const { holder } = inForce(file);
  return holder !== null && !left(holder);
}

/** True for the one caller that may tell it. False when the claim can't be saved, so nothing repeats with every message. With `hold`, it
 *  counts as told only once this process has ended well. */
function claimTelling(file, { hold: held = false } = {}) {
  const content = held ? `${olderCopy ?? process.pid}-${Date.now()}` : "";
  const { holder } = inForce(file);
  if (holder !== null && !left(holder)) return false;
  const claim = holder === null ? file : `${file}.${holder}`;
  if (!create(claim, content)) return false;
  // Another hook may have taken it over and told it since the look above.
  if (inForce(file).files.at(-1) !== claim) {
    try { fs.unlinkSync(claim); } catch { /* It counts for nothing where it is. */ }
    return false;
  }
  if (held) hold([[file, content]]);
  return true;
}

/** Gives back what this process holds, for a hook that failed before it could answer. */
function letGo() {
  for (const [file, holder] of mine) {
    try {
      const now = inForce(file);
      if (now.holder === holder) fs.unlinkSync(now.files.at(-1));
    } catch { /* It is offered again once this process has ended. */ }
    mine.delete(file);
  }
}

/** Whether a hook took this and ended before anyone read it. */
const wasCutOff = (file) => left(inForce(file).holder);

/** Holds, until this process ends, what the newer hook it ran told (that hook's output on FROM_NEWER_HOOK). */
function holdFor(output) {
  try { hold(JSON.parse(String(output))); } catch { /* It told nothing. */ }
}

module.exports = { claimTelling, holdFor, isTold, letGo, wasCutOff };
