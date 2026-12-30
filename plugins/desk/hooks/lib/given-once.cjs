"use strict";

// What a session is told once has a claim file, created exclusively by whoever tells it, so two hooks that overlap can't both tell it.
// Copilot reads a hook's answer only once the hook has ended, and throws it away when it stops the hook at its limit. So a hook holds
// its claims: each file names the hook's process until the hook has ended well, and is empty from then on. A claim whose hook is gone
// was never read, so the next one to ask takes it over. An empty file, which is all older releases leave, always counts as told.
const fs = require("node:fs");
const path = require("node:path");

// Longer than any host lets a hook run, so another process that has since got the same id doesn't keep a claim held.
const HELD_MS = 60 * 1000;
const HELD = /^(\d+)-(\d+)$/u;

const mine = new Map();

/** What the claim holds: null when there is none, "" once told, otherwise the hook that holds it. A claim that can't be read counts as told. */
function read(file) {
  try { return fs.readFileSync(file, "utf8"); } catch (error) { return error.code === "ENOENT" ? null : ""; }
}

function running(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

function left(holder) {
  const held = HELD.exec(holder ?? "");
  return held !== null && (Math.abs(Date.now() - Number(held[2])) > HELD_MS || !running(Number(held[1])));
}

function create(file, content) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(file, "wx", 0o600));
  } catch { return false; }
  try { fs.writeFileSync(file, content); return true; } catch { /* A full disk: nothing is told, and nothing is left behind. */ }
  try { fs.unlinkSync(file); } catch { /* Left empty, so it counts as told. */ }
  return false;
}

// One of several that find the same claim left behind gets it: the lock is named after its holder, and the claim is read again under it.
function takeOver(file, holder, content) {
  const lock = `${file}.${holder}`;
  if (!create(lock, "")) return false;
  try {
    if (read(file) !== holder) return false;
    fs.writeFileSync(file, content);
    return true;
  } catch { return false; } finally {
    try { fs.unlinkSync(lock); } catch { /* It only names a hook that is gone. */ }
  }
}

function settle(code) {
  for (const [file, holder] of mine) {
    try { if (code === 0 && read(file) === holder) fs.truncateSync(file, 0); } catch { /* The claim stays held, and is offered again. */ }
  }
}

/** Whether this was told, or is being told by a hook that is still running. */
function isTold(file) {
  const holder = read(file);
  return holder !== null && !left(holder);
}

/** True for the one caller that may tell it. False when the claim can't be saved, so nothing repeats with every message. With `hold`, it
 *  counts as told only once this process has ended well. */
function claimTelling(file, { hold = false } = {}) {
  const content = hold ? `${process.pid}-${Date.now()}` : "";
  const holder = read(file);
  if (!(holder === null ? create(file, content) : left(holder) && takeOver(file, holder, content))) return false;
  if (hold) {
    if (mine.size === 0) process.once("exit", settle);
    mine.set(file, content);
  }
  return true;
}

/** Gives back what this process holds, for a hook that failed before it could answer. */
function letGo() {
  for (const [file, holder] of mine) {
    try { if (read(file) === holder) fs.unlinkSync(file); } catch { /* It is offered again once this process has ended. */ }
    mine.delete(file);
  }
}

/** Whether a hook took this and ended before anyone read it. */
const wasCutOff = (file) => left(read(file));

module.exports = { claimTelling, isTold, letGo, wasCutOff };
