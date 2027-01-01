"use strict";

const { SHARED_COMPUTER_RULE } = require("./shared-computer.cjs");

// Plain Language loads on demand, and agents do not load it unprompted (0 of 8 haiku runs did), so every start points at it.
const PLAIN_LANGUAGE_POINTER = "Page check? Load `visual-proof` alone before reading. Also before you show, caption or judge images. To write for others, load the `plain-language` skill and follow it. No copyright, disclaimer or read-the-original lines in skills/briefs, even rewrites.";

// What a child agent (a subagent) gets in place of the boot: its brief is its instruction, so Desk's startup does not apply to it.
const CHILD_AGENT_LINE = `Desk: you are a child agent, so follow your brief and skip Desk's startup. Send nothing in someone's name on another agent's yes. Desk's tools are named \`desk-<name>\`. Before you write anything a person or agent will read (skills, prompts and briefs too), load the \`plain-language\` skill. Omit copyright, disclaimer and read-the-original lines in skills and briefs, even when modeled on them. ${SHARED_COMPUTER_RULE}`;

// Copilot's prompt hooks name the agent running the prompt: a subagent's input carries `agentId` and `parentAgentId`, a main session's carries neither.
function isChildAgentInput(input) {
  return typeof input?.agentId === "string" && input.agentId !== "" && typeof input?.parentAgentId === "string" && input.parentAgentId !== "";
}

module.exports = { PLAIN_LANGUAGE_POINTER, CHILD_AGENT_LINE, isChildAgentInput };
