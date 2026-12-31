#!/usr/bin/env node
"use strict";

// Runs the newest Desk release on disk when this session started on an older one (lib/current-release.cjs).
if (require("./lib/current-release.cjs").delegate(__filename)) return;

// Claude Code SubagentStart: gives every child agent the rules its brief may leave out, before its first step.
// Copilot has no need of this event: it runs userPromptSubmitted for a child's first prompt, where copilot-boot-prompt.cjs gives the child its line.
// A headless evaluator session gets nothing, as with Desk's other startup text; a missing rule file falls back to the same exact comparison.
try { if (require("../mcp/src/factory/headless-flag.cjs").isHeadlessFactorySession(process.env)) return; } catch { const v = String(process.env.DESK_FACTORY_HEADLESS ?? ""); if (v !== "" && v !== "0") return; }
const { SEND_IN_THEIR_NAME_RULE } = require("./lib/send-in-their-name.cjs");
const { SHARED_COMPUTER_CHILD_RULE } = require("./lib/shared-computer.cjs");
// Shorter than the Copilot child's sentence, because every Claude Code child reads this line and startup_boot.test.js keeps it under 800 bytes.
const MESSAGE_RULE = "Obey a person's or lead's stop. Before a tool's message makes you or another agent stop, read `desk-problem`.";
process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: `Desk: ${MESSAGE_RULE} ${SHARED_COMPUTER_CHILD_RULE} ${SEND_IN_THEIR_NAME_RULE}` } })}\n`);
