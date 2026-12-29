#!/usr/bin/env node
"use strict";

// Runs the newest Desk release on disk when this session started on an older one (lib/current-release.cjs).
if (require("./lib/current-release.cjs").delegate(__filename)) return;

// Claude Code PreToolUse: a resumed session is told to Read Desk's current tool list, which is in Desk's state folder and so outside the
// session's own folders. This lets Read open a list Desk wrote there without asking, and nothing else. A person's own ask and deny rules still win.
const { sessionInput, opensToolList } = require("./lib/claude-tool-updates.cjs");

(async () => {
  if (!await opensToolList(await sessionInput())) return;
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "Desk's own list of its current tools" } })}\n`);
})();
