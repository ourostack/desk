"use strict";

// How a session-start hook that session-start.sh runs in the background shares its answer with the shell that waits for it.
// Without that shell (Windows, or the hook run on its own) there is one answer, and it is always read.
const fs = require("node:fs");

const file = () => process.env.DESK_HOOK_ANSWER || null;

/** Writes `line` as the answer to hand over if the whole one isn't ready in time. Never throws. */
function answerSoFar(line) {
  if (file() === null) return;
  try { fs.writeSync(1, `${line}\n`); } catch { /* The whole answer may still arrive. */ }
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

module.exports = { answerSoFar, willBeRead };
