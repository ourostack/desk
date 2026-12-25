#!/usr/bin/env node
"use strict";

// Claude Code UserPromptSubmit: hands the agent the note its last turn's end left (lib/turn-end-note.cjs), once, beside the new prompt.
// With no note, or on any failure, it prints nothing, and it always exits 0. Copilot's copy is in copilot-boot-prompt.cjs.
require("./lib/factory-end.cjs").readInput(process.stdin, 1000).then((payload) => {
  if (payload === null || payload.agent_id) return;
  const note = require("./lib/turn-end-note.cjs").takeNote(process.env, payload.session_id);
  if (note !== null) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: note } })}\n`);
}).catch(() => { /* A note is never worth a failed prompt. */ });
