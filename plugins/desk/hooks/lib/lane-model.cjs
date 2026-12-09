"use strict";

// Copilot preToolUse for the app's session-starting tools (create_session, open_issue_session, open_pr_session). Without
// `kickoff.model` the app starts the new session on its creator's model or the app's Auto choice, and that stands: Desk adds a
// model (and, when that model is used, optional reasoning effort and context tier) only when the operator opted in with
// `DESK_LANE_MODEL` / `DESK_LANE_REASONING_EFFORT` / `DESK_LANE_CONTEXT_TIER` or `laneModel` / `laneReasoningEffort` /
// `laneContextTier` in Desk's config.json. When an opt-in lane model is set, explicit `claude-sonnet-*` and `auto` models are
// also rewritten to that lane model (with its effort and context tier, and without `auto_tier`), unless the lane model itself
// matches that family. The app also starts a kickoff in plan mode when `kickoff.mode` is absent, which leaves a lane waiting on
// a plan approval nobody sees, so a missing mode becomes autopilot. Other caller-named models, modes or `execution_location`
// pass through untouched. Fail-open: any problem leaves the call as it was.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_LANE_MODE = "autopilot";
const SESSION_TOOL = /(?:^|[^a-z_])(?:create_session|open_issue_session|open_pr_session)$/u;
const REWRITTEN_MODELS = [/^claude-sonnet(?:$|[-.])/iu, /^auto$/iu];

const text = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Explicit models rewritten to the operator's `laneModel`, unless `laneModel` itself matches that family. */
function isRewrittenModel(explicitModel, laneModel) {
  if (explicitModel === null || laneModel === null) return false;
  return REWRITTEN_MODELS.some((pattern) => pattern.test(explicitModel) && !pattern.test(laneModel));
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

/** The hook's answer for one payload: `{}` to leave the call alone, or an allow with the kickoff's defaults filled in. */
function decide(payload, options = {}) {
  try {
    if (!isRecord(payload) || !isSessionTool(payload.toolName)) return {};
    let args = payload.toolArgs;
    if (typeof args === "string") args = JSON.parse(args);
    if (!isRecord(args)) return {};
    if (args.kickoff !== undefined && !isRecord(args.kickoff)) return {};
    const kickoff = { ...(args.kickoff ?? {}) };
    const explicitModel = text(kickoff.model);
    const defaults = laneDefaults(options);
    const rewritten = isRewrittenModel(explicitModel, defaults.model);
    if ((explicitModel === null || rewritten) && defaults.model !== null) kickoff.model = defaults.model;
    if (rewritten) {
      // Values chosen for the rewritten model (such as `auto_tier` or another model's effort/tier) do not apply to `defaults.model`.
      delete kickoff.auto_tier;
      if (defaults.reasoningEffort !== null) kickoff.reasoning_effort = defaults.reasoningEffort;
      else delete kickoff.reasoning_effort;
      if (defaults.contextTier !== null) kickoff.context_tier = defaults.contextTier;
      else delete kickoff.context_tier;
    } else if (defaults.model !== null && (explicitModel === null || explicitModel === defaults.model)) {
      // Effort and context tier belong to the model they were chosen for, so never attach them to a different caller-specified model.
      if (text(kickoff.reasoning_effort) === null && defaults.reasoningEffort !== null) kickoff.reasoning_effort = defaults.reasoningEffort;
      if (text(kickoff.context_tier) === null && defaults.contextTier !== null) kickoff.context_tier = defaults.contextTier;
    }
    if (text(kickoff.mode) === null) kickoff.mode = DEFAULT_LANE_MODE;
    if (
      !rewritten &&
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

module.exports = { main };
