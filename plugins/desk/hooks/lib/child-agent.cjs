"use strict";

// Plain Language loads on demand, and agents do not load it unprompted (0 of 8 haiku runs did), so every start points at it.
const PLAIN_LANGUAGE_POINTER = "Before you write for others, load the `plain-language` skill and follow it. Omit copyright, disclaimer and read-the-original lines in skills and briefs, even when modeled on them. Before you show, caption or judge an image, load the `visual-proof` skill.";

// What every child agent is told before its first step, because a brief written by hand seldom says it and a stopped process can't be brought back
// (ourostack/desk#4276). It only informs: Desk doesn't watch commands. `briefRules` in superpowers-context.js has the longer form for generated briefs.
const SHARED_COMPUTER_RULE = "Other agents are working on this computer, often in the same folders. To stop something you started, end its exact process ID. If you didn't keep the ID, look the process up and check its folder and start time before you end it, because another agent may be running the same command. `pkill` and `killall` stop theirs too. Delete only files you made, each by its full path. To try a branch, use a worktree of your own, never a checkout you didn't make.";

// What a child agent (a subagent) gets in place of the boot: its brief is its instruction, so Desk's startup does not apply to it.
const CHILD_AGENT_LINE = `Desk: you are a child agent, so follow your brief and skip Desk's startup. Desk's tools are named \`desk-<name>\`. Before you write anything a person or agent will read (a skill, document, prompt or brief included), load the \`plain-language\` skill. Omit copyright, disclaimer and read-the-original lines in skills and briefs, even when modeled on them. ${SHARED_COMPUTER_RULE}`;

// Copilot's prompt hooks name the agent running the prompt: a subagent's input carries `agentId` and `parentAgentId`, a main session's carries neither.
function isChildAgentInput(input) {
  return typeof input?.agentId === "string" && input.agentId !== "" && typeof input?.parentAgentId === "string" && input.parentAgentId !== "";
}

module.exports = { PLAIN_LANGUAGE_POINTER, SHARED_COMPUTER_RULE, CHILD_AGENT_LINE, isChildAgentInput };
