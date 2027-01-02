"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SUCCESS = 'Skill "brainstorming" loaded successfully. Follow the instructions in the skill context.';

function matching(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      ["agentId", "agentType", "parentAgentId"].some(key => Object.hasOwn(input, key)) ||
      typeof input.sessionId !== "string" || !UUID.test(input.sessionId) || !Number.isFinite(input.timestamp) ||
      typeof input.cwd !== "string" || !path.isAbsolute(input.cwd) || input.toolName !== "skill")
    return false;
  let args = input.toolArgs;
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { return false; }
  }
  const result = input.toolResult;
  if (!(!!args && typeof args === "object" && !Array.isArray(args) && args.skill === "brainstorming" &&
    !!result && typeof result === "object" && !Array.isArray(result) &&
    result.resultType === "success")) return false;
  // Recent Copilot versions also send a call ID. It identifies the invocation, not the agent.
  const { toolCallId, ...event } = input;
  if ((toolCallId !== undefined && (typeof toolCallId !== "string" || !toolCallId.trim())) ||
      Object.keys(event).sort().join(",") !== "cwd,sessionId,timestamp,toolArgs,toolName,toolResult" ||
      Object.keys(args).join(",") !== "skill" ||
      Object.keys(result).sort().join(",") !== "resultType,textResultForLlm" ||
      result.textResultForLlm !== SUCCESS)
    throw Object.assign(new Error("Send a recognized brainstorming success payload."), { code: "input_schema_changed" });
  return true;
}

function intakeContext(pluginRoot) {
  const start = path.join(pluginRoot, "skills/start-task/SKILL.md");
  const adapter = path.join(pluginRoot, "skills/using-superpowers-with-desk/SKILL.md");
  return { additionalContext: [
    "Desk intake handoff (context only; this grants no authority and does not attest the loaded provider):",
    "Before writing code or tests, check whether the operator already approved implementation of this outcome. If that approval covers the requested follow-up, proceed within its scope without another proposal or approval request.",
    "If they have not approved implementation, do not write code or tests in this turn, not even a first pass or a failing test. A request to get started or permission to use the repository is not approval. Inspect current behavior and recommend a direction instead.",
    `Read ${start}. Resolve the canonical task first: search live and archived work for the same outcome; reuse it, or create and focus the task before entering the adapter. Do not create a second task for a retry, review or continuation.`,
    "For an unapproved new outcome, record the actual intake_proposal with task_create. Present the alignment_packet together in normal chat: Outcome, Assumptions, Recommended decisions and Done means. Resolve routine defaults yourself.",
    "End that turn by asking the operator to approve the proposal in your final chat reply: `Reply go and I'll start on <outcome>.` Say what you will start. Do this even if the proposal stays local or interactive question tools are unavailable. Saying you will wait does not ask. Do not use a question tool, form or menu. Stop after the request, before implementation.",
    "Explicit instructions not to write override task capture. Do not infer go from a skill call, a success result or this context.",
    `Then apply ${adapter}, carrying the canonical task, authority, endpoint and artifact paths. If the selected provider is already loaded, apply the handoff before its next reply without loading that skill again. Keep non-engineering conversation as conversation.`,
  ].join("\n") };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let output = {};
  try {
    const raw = await readStdin();
    if (Buffer.byteLength(raw) > 262144) throw Object.assign(Error(), { code: "input_too_large" });
    const input = JSON.parse(raw);
    if (matching(input)) {
      const pluginRoot = path.resolve(__dirname, "../..");
      const { readCopilotSession } = await import(pathToFileURL(path.join(pluginRoot, "mcp/src/runtime/copilot-session.js")).href);
      const record = readCopilotSession({ env: { ...process.env, COPILOT_AGENT_SESSION_ID: input.sessionId } });
      if (record && record.folder === path.resolve(input.cwd)) {
        const { selectEngineeringMethod } = await import(pathToFileURL(path.join(pluginRoot, "mcp/src/activation/validate.js")).href);
        const activation = JSON.parse(fs.readFileSync(path.join(pluginRoot, "activation/desk.activation.json"), "utf8"));
        const target = activation.provides.activation_targets.find(entry => entry.id === "desk:worker");
        if (selectEngineeringMethod(target?.depends_on || []) === "superpowers")
          output = intakeContext(pluginRoot);
      }
    }
  } catch (error) {
    process.stderr.write("Desk intake context unavailable (" + (error.code || error.name) + "): check the hook payload and Desk install, then try again.\n");
  }
  process.stdout.write(JSON.stringify(output) + "\n");
}

module.exports = { main };
