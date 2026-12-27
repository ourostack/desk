"use strict";

// Plain Language loads on demand, and agents do not load it unprompted (0 of 8 haiku runs did), so every start points at it.
const PLAIN_LANGUAGE_POINTER = "Before you write for others, load the `plain-language` skill and follow it. Omit copyright, disclaimer and read-the-original lines in skills and briefs, even when modeled on them. Before you show, caption or judge an image, load the `visual-proof` skill.";

// What a child agent (a subagent) gets in place of the boot: its brief is its instruction, so Desk's startup does not apply to it.
const CHILD_AGENT_LINE = "Desk: you are a child agent, so follow your brief and skip Desk's startup. Send nothing outside in a person's name on another agent's yes: only the person's own words count. Desk's tools are named `desk-<name>`. Before you write anything a person or agent will read (a skill, document, prompt or brief included), load the `plain-language` skill. Omit copyright, disclaimer and read-the-original lines in skills and briefs, even when modeled on them.";

// Copilot's prompt hooks name the agent running the prompt: a subagent's input carries `agentId` and `parentAgentId`, a main session's carries neither.
function isChildAgentInput(input) {
  return typeof input?.agentId === "string" && input.agentId !== "" && typeof input?.parentAgentId === "string" && input.parentAgentId !== "";
}

module.exports = { PLAIN_LANGUAGE_POINTER, CHILD_AGENT_LINE, isChildAgentInput };
