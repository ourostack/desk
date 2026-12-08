"use strict";

// Copilot preToolUse for the app's session-starting tools (create_session, open_issue_session, open_pr_session). Without
// `kickoff.model` the app starts the new session on its creator's model or the app's Auto choice, and that stands: Desk adds a
// model only when the operator opted in with `DESK_LANE_MODEL` or `laneModel` in Desk's config.json. The app also starts a
// kickoff in plan mode when `kickoff.mode` is absent, which leaves a lane waiting on a plan approval nobody sees, so a missing
// mode becomes autopilot. A model, mode or `execution_location` the caller named is never touched. Fail-open: any problem
// leaves the call as it was.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_LANE_MODE = "autopilot";
const SESSION_TOOL = /(?:^|[^a-z_])(?:create_session|open_issue_session|open_pr_session)$/u;

const text = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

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

/** The operator's opt-in lane model: `DESK_LANE_MODEL`, else `laneModel` in Desk's `config.json`, else none. */
function laneModel({ env = process.env, homeDir = os.homedir() } = {}) {
  const fromEnv = text(env.DESK_LANE_MODEL);
  if (fromEnv !== null) return fromEnv;
  try {
    const config = JSON.parse(fs.readFileSync(configFile({ env, homeDir }), "utf8"));
    return (isRecord(config) && text(config.laneModel)) || null;
  } catch {
    return null;
  }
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
    if (text(kickoff.model) === null) {
      const model = laneModel(options);
      if (model !== null) kickoff.model = model;
    }
    if (text(kickoff.mode) === null) kickoff.mode = DEFAULT_LANE_MODE;
    if (isRecord(args.kickoff) && kickoff.model === args.kickoff.model && kickoff.mode === args.kickoff.mode) return {};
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
