"use strict";

// How a session-start hook that session-start.sh runs in the background shares its answer with the shell that waits for it.
// Without that shell (Windows, or the hook run on its own) there is one answer, and it is always read.
const fs = require("node:fs");
const { performance } = require("node:perf_hooks");

const file = () => process.env.DESK_HOOK_ANSWER || null;

/** Writes `line` as the answer to hand over if the whole one isn't ready in time. Never throws. */
function answerSoFar(line) {
  if (file() === null) return;
  try { fs.writeSync(1, `${line}\n`); } catch { /* The whole answer may still arrive. */ }
}

/** How long after this process started its whole answer should be ready: `usual`, or less when the machine was slow to start it. The shell hands over what is there 10 s after it saved the input (session-start.sh), and made the answer file just before that wait. */
function readyWithin(usual) {
  if (file() === null) return usual;
  try { return Math.min(usual, fs.statSync(file()).birthtimeMs + 9000 - performance.timeOrigin); } catch { return usual; }
}

let taken = null;
/** True when the answer this hook is about to give will be read, so it may claim what is delivered only once. */
function willBeRead() {
  if (file() === null) return true;
  if (taken === null) {
    try { fs.closeSync(fs.openSync(`${file()}.taken`, "wx", 0o600)); taken = true; } catch { taken = false; }
  }
  return taken;
}

// A busy computer can start a session's first turn long before it starts Desk's tools, so a text that says to call desk_status needs this after it. session-start.sh has it word for word; a test compares them.
const TOOLS_LATE = "If you can't find desk_status, it's probably still being started, which can take over an hour on a busy computer: carry on without it and look again later.";

module.exports = { answerSoFar, readyWithin, willBeRead, TOOLS_LATE };
