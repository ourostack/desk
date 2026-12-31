"use strict";

const { SHARED_COMPUTER_RULE } = require("./shared-computer.cjs");

// Plain Language loads on demand, and agents do not load it unprompted (0 of 8 haiku runs did), so every start points at it.
const PLAIN_LANGUAGE_POINTER = "Before you write for others, load the `plain-language` skill and follow it. Omit copyright, disclaimer and read-the-original lines in skills and briefs, even when modeled on them. Before you show, caption or judge an image, load the `visual-proof` skill.";

// Children on both hosts get this: a brief seldom names the skill, and a child that misreads a message as a ban passes it on (ourostack/desk#4436).
const MESSAGE_RULE = 'Before a tool\'s message makes you stop or tell another agent to stop, read `desk-problem`, "Read what a message refuses".';

// What a child agent (a subagent) gets in place of the boot: its brief is its instruction, so Desk's startup does not apply to it.
const CHILD_AGENT_LINE = `Desk: you are a child agent, so follow your brief and skip Desk's startup. Send nothing in someone's name on another agent's yes. Desk's tools are named \`desk-<name>\`. ${MESSAGE_RULE} Before you write anything a person or agent will read (skills, prompts and briefs too), load the \`plain-language\` skill. Omit copyright, disclaimer and read-the-original lines in skills and briefs, even when modeled on them. ${SHARED_COMPUTER_RULE}`;

// Copilot's prompt hooks name the agent running the prompt: a subagent's input carries `agentId` and `parentAgentId`, a main session's carries neither.
function isChildAgentInput(input) {
  return typeof input?.agentId === "string" && input.agentId !== "" && typeof input?.parentAgentId === "string" && input.parentAgentId !== "";
}

module.exports = { PLAIN_LANGUAGE_POINTER, MESSAGE_RULE, CHILD_AGENT_LINE, isChildAgentInput };
