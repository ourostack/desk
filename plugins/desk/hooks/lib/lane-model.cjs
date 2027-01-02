"use strict";

// A successor continues an existing job. Check it before applying any model defaults for new work.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { succession, expectedSetup, matchesSetup } = require("../../mcp/src/runtime/successor-setup.cjs");

const { replacedNote, HELD } = require("../../mcp/src/runtime/replaced-drain.cjs");

const DEFAULT_LANE_MODE = "autopilot";
const SESSION_TOOL = /(?:^|[^a-z_])(?:create_session|open_issue_session|open_pr_session|archive_session)$/u;

const text = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const VERIFY_FIRST_REPLY = "After the first reply, call get_session with the successor's full ID. Verify actual model, effort and context before transferring work or retiring its predecessor.";
const pick = ({ model, reasoning_effort, context_tier }) => JSON.stringify({ model, reasoning_effort, context_tier });

/** What a successor's creator needs to know. The session starts either way, on the setup it was given. */
function successorNote(handoff, kickoff, env) {
  const expected = expectedSetup(handoff, env);
  if (!expected) {
    return `Make sure the predecessor's model, effort and context match what you asked for: ${pick(kickoff)}. Desk couldn't read the predecessor's here, so look on its own host. ${VERIFY_FIRST_REPLY}`;
  }
  if (!matchesSetup(expected, kickoff) || kickoff.auto_tier) {
    return `Make sure this successor should run on a different setup from the session it replaces. The predecessor's: ${pick(expected)}. Asked for: ${pick(kickoff)}${kickoff.auto_tier ? " with auto_tier" : ""}. ` +
      `A replacement once ran on a smaller model without anyone choosing that. If this wasn't a choice, start another with the predecessor's setup and no auto_tier, and archive this one before it takes over work. ${VERIFY_FIRST_REPLY}`;
  }
  return VERIFY_FIRST_REPLY;
}

/** `create_session`, or the same tool under a server prefix (`app-create_session`, `app/create_session`). */
function isSessionTool(name) {
  return typeof name === "string" && SESSION_TOOL.test(name);
}

/** Desk's state folder, where the drains config also lives. */
function configFile({ env = process.env, homeDir = os.homedir() } = {}) {
  const configured = text(env.XDG_STATE_HOME);
  const stateHome = configured !== null && path.isAbsolute(configured) ? configured : path.join(homeDir, ".local", "state");
  return path.join(stateHome, "ouroboros-skills", "desk", "config.json");
}

/** The operator's opt-in lane defaults: env overrides, else Desk's `config.json`, else none. */
function laneDefaults({ env = process.env, homeDir = os.homedir() } = {}) {
  let config = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile({ env, homeDir }), "utf8"));
    if (isRecord(parsed)) config = parsed;
  } catch {
    config = null;
  }
  return {
    model: text(env.DESK_LANE_MODEL) ?? (config && text(config.laneModel)) ?? null,
    reasoningEffort: text(env.DESK_LANE_REASONING_EFFORT) ?? (config && text(config.laneReasoningEffort)) ?? null,
    contextTier: text(env.DESK_LANE_CONTEXT_TIER) ?? (config && text(config.laneContextTier)) ?? null,
  };
}

/** Unrecognized tools and unreadable inputs pass through. */
function decide(payload, options = {}) {
  const replaced = isRecord(payload) ? replacedNote(payload, { home: path.join(path.dirname(configFile(options)), "drains") }) : null;
  if (replaced?.hold) return { permissionDecision: "deny", permissionDecisionReason: `${replaced.note} ${HELD}` };
  const result = laneDecision(payload, options);
  return replaced ? { ...result, additionalContext: [replaced.note, result.additionalContext].filter(Boolean).join("\n\n") } : result;
}

function laneDecision(payload, options) {
  try {
    if (!isRecord(payload) || !isSessionTool(payload.toolName)) return {};
    let args = payload.toolArgs;
    if (typeof args === "string") args = JSON.parse(args);
    if (!isRecord(args)) return {};
    if (payload.toolName.endsWith("archive_session")) {
      const { scheduleWarning } = require("../../mcp/src/runtime/schedules.js");
      const additionalContext = scheduleWarning(args.id, null, options);
      return additionalContext ? { additionalContext } : {};
    }
    if (args.kickoff !== undefined && !isRecord(args.kickoff)) return {};
    const kickoff = { ...(args.kickoff ?? {}) };
    if (text(kickoff.mode) === null) kickoff.mode = DEFAULT_LANE_MODE;
    const handoff = succession(kickoff.prompt);
    if (handoff) {
      const additionalContext = successorNote(handoff, kickoff, options.env);
      return kickoff.mode === args.kickoff.mode ? { additionalContext } : { permissionDecision: "allow", modifiedArgs: { ...args, kickoff }, additionalContext };
    }
    const explicitModel = text(kickoff.model);
    const defaults = laneDefaults(options);
    if (defaults.model !== null && (explicitModel === null || explicitModel === defaults.model)) {
      if (explicitModel === null) kickoff.model = defaults.model;
      // Effort and context tier belong to the model they were chosen for, so never attach them to a different caller-specified model.
      if (text(kickoff.reasoning_effort) === null && defaults.reasoningEffort !== null) kickoff.reasoning_effort = defaults.reasoningEffort;
      if (text(kickoff.context_tier) === null && defaults.contextTier !== null) kickoff.context_tier = defaults.contextTier;
    }
    if (
      isRecord(args.kickoff) &&
      kickoff.model === args.kickoff.model &&
      kickoff.reasoning_effort === args.kickoff.reasoning_effort &&
      kickoff.context_tier === args.kickoff.context_tier &&
      kickoff.mode === args.kickoff.mode
    ) return {};
    return { permissionDecision: "allow", modifiedArgs: { ...args, kickoff } };
  } catch {
    return {};
  }
}

function main(stdin = process.stdin, stdout = process.stdout) {
  let input = "";
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk) => { input += chunk; });
  stdin.on("end", () => {
    let payload = null;
    try { payload = JSON.parse(input); } catch { /* not a payload: leave the call alone */ }
    stdout.write(`${JSON.stringify(decide(payload))}\n`);
  });
}

module.exports = { decide, main };
