#!/usr/bin/env node
"use strict";

// Claude Code UserPromptSubmit: hands the agent the note its last turn's end left (lib/turn-end-note.cjs), once, beside the new prompt.
// With no note, or on any failure, it prints nothing, and it always exits 0. Copilot's copy is in copilot-boot-prompt.cjs.
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const payload = JSON.parse(input);
    if (payload.agent_id) return;
    const note = require("./lib/turn-end-note.cjs").takeNote(process.env, payload.session_id);
    if (note !== null) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: note } })}\n`);
  } catch { /* A note is never worth a failed prompt. */ }
});
