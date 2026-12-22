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
    "If this is engineering work on this Desk, apply its existing intake contract before your next reply.",
    `Read ${start}. Resolve the canonical task first: search live and archived work for the same outcome; reuse it, or create and focus the task before entering the adapter. Do not create a second task for a retry, review or continuation.`,
    "Permission to work in a repository settles where, not what to build. For an unapproved new outcome, inspect the current behavior, record the actual intake_proposal with task_create and present its returned alignment_packet contents together: Outcome, Assumptions, Recommended decisions and Done means. Resolve routine defaults yourself. End your reply by asking for go in normal chat, never a form or menu. If you cannot ask, say implementation waits for go. Stop before editing code or tests.",
    "Consume existing go and settled choices without reopening approval. Explicit instructions not to write override task capture. Do not infer go from a skill call, a success result or this context.",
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
