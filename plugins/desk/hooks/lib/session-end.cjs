"use strict";

// Session end, the one command each host registers for it. On Windows every registered command is its own PowerShell process,
// about 0.75 s before any work, so the unpushed-commit check (sync-end.cjs) runs in a detached worker too.
// The hook reads the payload once and hands it to one detached worker (`--worker`) that runs the check, so it exits well inside the
// host's timeout however slow loading Desk or Git is (see detach-worker.cjs). For Copilot on Windows, PowerShell does that part itself
// (`payloadFrom` below). Nothing the host does depends on it. The factory's
// capture (factory-end.cjs) is not registered: it runs only where someone registers it.

const path = require("node:path");
const { Readable } = require("node:stream");
const { limitWorker, startDetached } = require("./detach-worker.cjs");
const syncEnd = require("./sync-end.cjs");

const ENTRY = path.join(__dirname, "..", "session-end.cjs");
const headless = (env) => { try { return require("../../mcp/src/factory/headless-flag.cjs").startupChangesNothing(env); } catch { return [env?.DESK_FACTORY_HEADLESS, env?.DESK_READ_ONLY_CHILD].some((v) => String(v ?? "") !== "" && String(v ?? "") !== "0"); } };

/** The session-end job for one payload. It is fail-open. */
function runJobs({ host, payload, env = process.env }) {
  return syncEnd.runHook({ host, payload, env });
}

// On Windows a process Node starts inherits PowerShell's output pipe, and Copilot waits for that pipe, so there PowerShell starts the
// worker itself (copilot-hooks.json). It passes the two fields the check reads in the environment: redirecting the
// worker's stdin would pass that pipe on too. If the worker can't start, this hook finds them there instead.
// The PowerShell uses no command from a module: without its saved index, Windows PowerShell reads every installed module to find one,
// for longer than Copilot waits. That is also why a locked-down PowerShell falls back to this hook and not to `Start-Process`.
function payloadFrom(stdin, env = process.env) {
  const payload = env.DESK_SESSION_END;
  delete env.DESK_SESSION_END;
  return payload === undefined ? stdin : Readable.from([payload]);
}

// The command line of the entry file `hooks/session-end.cjs`.
function main(argv = process.argv, stdin = process.stdin) {
  const host = argv[2];
  const work = argv[3] === "--worker"
    ? (limitWorker(), syncEnd.readInput(payloadFrom(stdin), 5000).then((payload) => runJobs({ host, payload })))
    : syncEnd.readInput(payloadFrom(stdin)).then((payload) => payload === null || headless(process.env) ? null : startDetached(ENTRY, [host, "--worker"], payload));
  work.then(() => process.exit(0), () => process.exit(0));
}

module.exports = { main };
