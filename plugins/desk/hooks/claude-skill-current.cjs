#!/usr/bin/env node
"use strict";

// Keep the host's original plugin root: a delegated hook would compare the new skill with itself.
process.stdout.on("error", () => {});
require("./lib/factory-end.cjs").readInput(process.stdin, 1000).then(async (payload) => {
  if (!payload) return;
  const additionalContext = await require("./lib/claude-skill-current.cjs").skillContext(payload);
  if (additionalContext) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: payload.hook_event_name, additionalContext } })}\n`);
}).catch(() => { /* A failed freshness check must never stop the session. */ });
