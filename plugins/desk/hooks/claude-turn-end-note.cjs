#!/usr/bin/env node
"use strict";

// Claude Code UserPromptSubmit: hands the agent the note its last turn's end left (lib/turn-end-note.cjs), once, beside the new prompt.
// Scheduled prompts arrive here too, so a running session can learn that a loaded skill changed without a hook on every tool.
require("./lib/factory-end.cjs").readInput(process.stdin, 1000).then(async (payload) => {
  if (payload === null || payload.agent_id) return;
  const note = require("./lib/turn-end-note.cjs").takeNote(process.env, payload.session_id, { hold: true });
  let skills = "";
  try { skills = await require("./lib/claude-skill-current.cjs").skillContext(payload); } catch { /* Keep the turn-end note. */ }
  const additionalContext = [skills, note].filter(Boolean).join("\n\n");
  if (additionalContext) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } })}\n`);
}).catch(() => { /* A note is never worth a failed prompt. */ });
