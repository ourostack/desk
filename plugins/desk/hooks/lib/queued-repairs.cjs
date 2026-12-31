"use strict";

// On Windows a process the session-start hook starts holds the host's pipe open until it ends, however it is detached. So there
// Copilot's registered command names a file for what the checks want started, and once the hook has answered it runs the hook
// again with `--repairs`, outside the pipe.

const fs = require("node:fs");
const { launchCommand, repairCommand } = require("./boot-checks.cjs");

function repairLaunchers() {
  const queue = process.env.DESK_START_REPAIRS;
  if (!queue) return {};
  const launchRepair = async (command, env) => fs.appendFileSync(queue, `${JSON.stringify({ command, sessionId: env.COPILOT_AGENT_SESSION_ID })}\n`, { mode: 0o600 });
  return { launchRepair, launch: (root, env) => launchRepair(repairCommand(root), env) };
}

async function startQueuedRepairs() {
  const { DESK_START_REPAIRS: queue, ...env } = process.env;
  if (!fs.existsSync(queue)) return; // a locked-down PowerShell can't look first
  const repairs = fs.readFileSync(queue, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  fs.unlinkSync(queue);
  await Promise.allSettled(repairs.map(({ command, sessionId }) => launchCommand(command, sessionId ? { ...env, COPILOT_AGENT_SESSION_ID: sessionId } : env)));
}

module.exports = { repairLaunchers, startQueuedRepairs };
