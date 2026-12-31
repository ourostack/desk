#!/usr/bin/env node
"use strict";

// Runs the newest Desk release on disk when this session started on an older one (lib/current-release.cjs).
if (require("./lib/current-release.cjs").delegate(__filename)) return;

const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const path = require("node:path");

// How long the hook may keep running after its output is written, for cancelled children to close.
const EXIT_GRACE_MS = 500;

const pluginRoot = process.env.PLUGIN_ROOT || path.resolve(__dirname, "..");
const foundationPath = path.join(pluginRoot, "skills", "using-desk", "SKILL.md");
// Copilot has no setting that makes a plugin's agent the default (Claude Code takes `agent` from settings.json), and the hook
// input does not say which agent runs, so every session is told to act as the worker unless it was started as another agent.
const workerPointer = `Unless started with \`--agent\` or the stand-down rule above applies (then skip this read too), act as Desk's worker: read ${path.join(pluginRoot, "agents", "worker.agent.md")} first.`;
// The same rule as BOOT_STAND_DOWN in mcp/src/util/startup-direction.js; the fallbacks below cannot load that module.
const BOOT_STAND_DOWN = "The boot's instructions are for the operator's session: a child agent with a bounded brief, or a session the operator told not to boot, follows its brief and ignores them.";
// The foundation points at the RFC through this line: the installed copy, which
// the agent can open from any repository. Computed, never read at startup.
const rfcPath = path.join(pluginRoot, "docs", "agentic-engineering-v3-rfc.md");
// The optional lines' deadline (lib/boot-checks.cjs `timing`), read where it is used: the module is loaded inside the hook's try blocks.
const optionalLinesDeadlineMs = () => require("./lib/boot-checks.cjs").timing.optionalLinesDeadlineMs;
const { performance } = require("node:perf_hooks");

// Copilot passes the session's working folder as `cwd` and the session id as `sessionId` in the hook input. Read
// them briefly and fall back to the process folder, so startup never waits on a host that leaves stdin open.
function readSessionInput() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve({ folder: process.cwd() });
      return;
    }
    let input = "";
    const finish = () => {
      clearTimeout(timer);
      process.stdin.destroy();
      try {
        const { cwd, sessionId, source } = JSON.parse(input);
        resolve({ folder: typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd(), sessionId, source });
      } catch {
        resolve({ folder: process.cwd() });
      }
    };
    const timer = setTimeout(finish, 500);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

// Copilot gives the Desk MCP server no session folder, so this hook records the one it was given, and the saved binding
// it sees, in a file keyed by the session id; the server reads it whenever it resolves its root (see
// mcp/src/runtime/copilot-session.js). It runs before the line below is composed, so the line and the server resolve alike.
// Writing the record never throws (a session must start without it); only a Desk install that cannot load the module reaches the fallback line.
async function recordSession({ folder, sessionId, source }) {
  const { recordCopilotSession } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "runtime", "copilot-session.js")).href);
  const { resolveActivationConfigPath } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "util", "paths.js")).href);
  recordCopilotSession({ sessionId, folder: path.resolve(folder), source, activationConfig: resolveActivationConfigPath({ env: process.env }), env: process.env });
}

// Every commit an agent makes in this repository carries a `Session: <id>` trailer (mcp/src/runtime/session-trailer.js), so a
// commit on another session's branch can be traced. Quiet and best-effort: a session must start whatever the repository's hooks look like.
async function installSessionTrailer(folder) {
  try {
    const { installSessionTrailerHooks } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "runtime", "session-trailer.js")).href);
    installSessionTrailerHooks(path.resolve(folder));
  } catch {
    // Not installed this time; the next session start tries again.
  }
}

// Copilot asks its agent for an AI co-author trailer on commits, and offers it the ask_user question form, unless the operator's
// Copilot settings turn them off. Desk forbids AI attribution and asks in plain chat (Claude's worker disallows AskUserQuestion), so
// each setting is turned off once, only when unset (mcp/src/runtime/copilot-commit-trailer.js). One line for each it changed.
async function hostSettingLines() {
  try {
    const { disableCoAuthorTrailer, disableAskUser } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "runtime", "copilot-commit-trailer.js")).href);
    const trailer = disableCoAuthorTrailer({ env: process.env });
    const askUser = disableAskUser({ env: process.env });
    // A first session usually sets both; one line keeps the startup context inside its budget.
    if (trailer.state === "set" && askUser.state === "set") {
      const file = path.join(process.env.COPILOT_HOME || path.join(process.env.HOME || process.env.USERPROFILE || require("node:os").homedir(), ".copilot"), "settings.json");
      return `Desk startup: set \`includeCoAuthoredBy: false\` and \`askUser: false\` in ${file}, so from the next session Copilot adds no AI co-author trailer and the ask_user form is off; in this session add no trailer and ask in plain chat. Desk keeps a value the operator sets.`;
    }
    return [trailer.line, askUser.line].filter(Boolean).join("\n\n");
  } catch {
    return "";
  }
}

async function nativeMemoryLine() {
  try {
    const { disableNativeMemory } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "runtime", "copilot-commit-trailer.js")).href);
    const result = disableNativeMemory({ env: process.env });
    if (result.state === "already") return "";
    if (result.state === "set") return result.line;
    if (result.line) process.stderr.write(result.line + "\n");
    return "Desk memory: repair native memory now.";
  } catch {
    process.stderr.write("Desk memory: set memory:false before continuing; the native settings helper failed.\n");
    return "Desk memory: repair native memory now.";
  }
}

// Copilot already loads the AGENTS.md at the root of the repository a session works in, so a session working in the desk
// itself (or in a folder of the desk's own repository) has the grants from the host, and a second copy only spends context.
function hostLoadsDeskAgentsFile(sessionFolder, root) {
  try {
    const deskRoot = fs.realpathSync(root);
    let folder = fs.realpathSync(sessionFolder);
    while (folder !== deskRoot) {
      if (fs.existsSync(path.join(folder, ".git"))) return false;
      const parent = path.dirname(folder);
      if (parent === folder) return false;
      folder = parent;
    }
    return true;
  } catch {
    return false;
  }
}

// The standing-authority line for the desk this session binds (mcp/src/runtime/standing-authority.js): `deskOnly` from a
// solo desk's AGENTS.md, and `withPerson()`, which in a Crew workspace reads the person's own desk, resolved without a
// network call. Never throws.
async function standingAuthorityLines(sessionFolder) {
  const none = { deskOnly: "", withPerson: async () => "" };
  try {
    const { resolveStartupRoot } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "util", "startup-direction.js")).href);
    const { resolveActivationConfigPath } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "util", "paths.js")).href);
    const { standingAuthorityLine } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "runtime", "standing-authority.js")).href);
    const bound = resolveStartupRoot({ activationConfigPath: resolveActivationConfigPath({ env: process.env }), env: process.env, hostProjectRoot: sessionFolder });
    if (!bound.root || bound.unavailable || bound.error) return none;
    const root = bound.root;
    // A Crew workspace's root AGENTS.md is the team's and grants nothing: there only the person's own desk counts.
    const { crewWorkspace } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "desk", "crew-roster.js")).href);
    const crew = crewWorkspace(root).crew === true;
    const deskOnly = crew || hostLoadsDeskAgentsFile(sessionFolder, root) ? "" : standingAuthorityLine({ root });
    const withPerson = async () => {
      if (!crew) return deskOnly;
      try {
        const { improvementPerson } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "desk", "improvement-person.js")).href);
        const who = await improvementPerson({ deskRoot: root, env: process.env });
        return who?.status === "ok" && who.personPrefix ? standingAuthorityLine({ root, personPrefix: who.personPrefix, crew }) : "";
      } catch {
        return "";
      }
    };
    return { deskOnly, withPerson };
  } catch {
    return none;
  }
}

// How to keep Desk's own saves from being pushed, or that they already are kept (mcp/src/runtime/push-hold.js).
async function pushHoldSection(sessionId) {
  try {
    const { pushHoldLine } = await import("../mcp/src/runtime/push-hold.js");
    return pushHoldLine(process.env, sessionId);
  } catch {
    return "";
  }
}

// Starts the session's boot at once (it runs detached, in the background) and hands over its result when it finishes inside the hook's
// budget. Copilot runs the first-prompt hook before this one on a new session, which has usually started it and delivered it already;
// then this adds nothing. A resumed session boots afresh. A result that is not ready is left for the next message or the first Desk tool
// reply (mcp/src/runtime/startup-boot.js). Never throws.
async function bootSection({ folder, sessionId, source }) {
  try {
    const boot = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "runtime", "startup-boot.js")).href);
    const { copilotBootRoot } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "util", "startup-direction.js")).href);
    if (!boot.autoBootEnabled(process.env) || !copilotBootRoot({ env: process.env, sessionFolder: folder })) return "";
    // On Windows a hook that starts the boot holds the host's pipe open until it ends; the first-prompt hook says so and the Desk server starts it.
    if (process.platform === "win32") return "";
    const key = boot.bootKey({ sessionId });
    if (key === null) return "";
    const { paths } = boot.startBoot({ key, folder, sessionId, env: process.env, fresh: source === "resume" });
    if (paths === null || boot.wasDelivered(paths)) return "";
    const result = await boot.awaitBoot({ paths, waitMs: Math.max(0, optionalLinesDeadlineMs() - performance.now()) });
    if (result.boot !== null) return require("./lib/staged-answer.cjs").willBeRead() && boot.claimDelivery(paths) ? boot.bootContext({ boot: result.boot }).text : "";
    return result.reason === "running" ? boot.pendingBootLine({ seconds: boot.bootAgeSeconds(paths) }) : "";
  } catch {
    return "";
  }
}

// On Windows a process this hook starts holds the host's pipe open until it ends, however it is detached. So there the registered command
// names a file for what the checks want started, and once this hook has answered it runs this file with `--repairs`, outside the pipe.
function repairLaunchers() {
  const queue = process.env.DESK_START_REPAIRS;
  if (!queue) return {};
  const { repairCommand } = require("./lib/boot-checks.cjs");
  const launchRepair = async (command, env) => fs.appendFileSync(queue, `${JSON.stringify({ command, sessionId: env.COPILOT_AGENT_SESSION_ID })}\n`, { mode: 0o600 });
  return { launchRepair, launch: (root, env) => launchRepair(repairCommand(root), env) };
}

async function startQueuedRepairs() {
  const { DESK_START_REPAIRS: queue, ...env } = process.env;
  const repairs = fs.readFileSync(queue, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  fs.unlinkSync(queue);
  const { launchCommand } = require("./lib/boot-checks.cjs");
  await Promise.allSettled(repairs.map(({ command, sessionId }) => launchCommand(command, sessionId ? { ...env, COPILOT_AGENT_SESSION_ID: sessionId } : env)));
}

// Let Desk's shared startup module resolve the root the way the Desk server will, with the session folder as the
// project folder, so the line never names a root the server will not use.
async function startupDirection() {
  try {
    const modulePath = path.join(pluginRoot, "mcp", "src", "util", "startup-direction.js");
    const { copilotStartupDirection } = await import(pathToFileURL(modulePath).href);
    const session = await readSessionInput();
    const sessionFolder = session.folder;
    await recordSession(session);
    await installSessionTrailer(sessionFolder);
    const direction = copilotStartupDirection({ env: process.env, sessionFolder });
    // The boot starts now, before the slower checks below, so it runs while they do.
    const bootResult = bootSection({ folder: sessionFolder, sessionId: session.sessionId, source: session.source });
    bootResult.catch(() => {});
    // The boot checks add one agent line only when one of them has something to say.
    const { runBootChecks, migrationLine } = require("./lib/boot-checks.cjs");
    // Desk's own migration Detect blocks run alongside the boot checks, and
    // add one line only when a migration is pending.
    // Copilot gives the session id on stdin only, and the checks look for this session's push hold by it.
    const env = session.sessionId ? { ...process.env, COPILOT_AGENT_SESSION_ID: session.sessionId } : process.env;
    const launchers = repairLaunchers();
    const optional = Promise.all([
      runBootChecks({ host: "copilot", env, sessionFolder, ...launchers }),
      migrationLine({ host: "copilot", env, sessionFolder, ...launchers }),
    ]);
    // The awaits below must not leave a rejection here unhandled (it would end the hook with no output); the race still
    // rejects into this function's catch, as before.
    optional.catch(() => {});
    // The operator's standing grants follow the startup line, so the session has them before any host default
    // (interaction-style, "Standing authority"). Read after the checks start, so it never delays them; a Crew member's
    // own section is raced on its own, and past the deadline the desk's own section stands alone.
    const standing = await standingAuthorityLines(sessionFolder);
    const personLine = standing.withPerson();
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, optionalLinesDeadlineMs() - performance.now()), null); });
    const [lines, standingLine] = await Promise.all([Promise.race([optional, late]), Promise.race([personLine, late])]);
    clearTimeout(timer);
    const bootText = await bootResult;
    // A delivered boot prints the desk's AGENTS.md, which already holds the grants: say them once.
    const standingText = standingLine || standing.deskOnly;
    const probe = String(standingText).split("\n")[3]?.replace(/^[-*\s]+/u, "").slice(0, 60);
    const granted = Boolean(probe) && bootText.includes(probe);
    return [direction, bootText, granted ? "" : standingText, await pushHoldSection(session.sessionId), ...(lines ?? [])].filter(Boolean).join("\n\n");
  } catch {
    return `Desk startup: Desk could not resolve its root in this hook, so the hook did not start the boot. Desk starts it with your first Desk tool reply; desk_status reports the root Desk actually bound. ${BOOT_STAND_DOWN}`;
  }
}

// The frontmatter only names and describes the skill for the host's skill list; dropping it here pays for the worker pointer
// inside the startup context budget.
function foundationText() {
  const foundation = fs.readFileSync(foundationPath, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n\s*/u, "").trimEnd();
  return foundation;
}

// The pointer to the on-demand Plain Language skill, with its blank line; a copy of the hook without the library adds nothing.
function plainLanguagePointer() {
  try { return `${require("./lib/child-agent.cjs").PLAIN_LANGUAGE_POINTER}\n\n`; } catch { return ""; }
}

// How to stop only this session's own processes, with its blank line; a copy of the hook without the library adds nothing.
function sharedComputerRule() {
  try { return `${require("./lib/shared-computer.cjs").SHARED_COMPUTER_RULE}\n\n`; } catch { return ""; }
}

function emit(additionalContext) {
  // The host waits for this process to end, not for its output: once the output is written, nothing left running (a
  // check past its budget, a migration block being stopped) may hold it for long. Cancelled children get a moment to close
  // first; the timer does not itself keep the process alive. Every repair and delivery it started is detached.
  // session-start.sh takes only whole lines, so there the answer ends with a newline.
  process.stdout.write(`${JSON.stringify({ additionalContext })}${process.env.DESK_HOOK_ANSWER ? "\n" : ""}`, () => setTimeout(() => process.exit(0), EXIT_GRACE_MS).unref());
}

(async () => {
  if (process.argv[2] === "--repairs") return startQueuedRepairs();
  // A headless evaluator session gets no startup output and starts nothing (mcp/src/factory/headless-flag.cjs); a missing rule file falls back to the same exact comparison.
  try { if (require("../mcp/src/factory/headless-flag.cjs").isHeadlessFactorySession(process.env)) return; } catch { const v = String(process.env.DESK_FACTORY_HEADLESS ?? ""); if (v !== "" && v !== "0") return; }
  // A Node older than Desk needs, with no newer one installed: say what to install and that a new session is needed.
  let nodeRequired = "";
  try { nodeRequired = require("./lib/node-required.cjs").nodeRequiredLine(); } catch { /* a check that cannot load never blocks the session */ }
  if (nodeRequired) {
    emit(`${nodeRequired}\n\n${sharedComputerRule()}`.trimEnd());
    return;
  }
  const memory = await nativeMemoryLine();
  const settings = await hostSettingLines();
  // When the rest is late, the agent gets this much (session-start.sh).
  try {
    require("./lib/staged-answer.cjs").answerSoFar(JSON.stringify({ additionalContext: `Desk's startup was still running when this session started. Call desk_status for the boot's result before you say anything about the desk's state. ${[BOOT_STAND_DOWN, settings, memory].filter(Boolean).join("\n\n")}\n\n${plainLanguagePointer()}${sharedComputerRule()}${workerPointer}\n\n${foundationText()}\n\nDesk RFC: ${rfcPath}` }));
  } catch { /* The whole answer names a foundation that can't be read. */ }
  try {
    const foundation = foundationText();
    const direction = await startupDirection();
    // The startup line leads, as in the Claude hook: a host that keeps only a preview of a long context still shows the boot imperative.
    // The boot names the RFC itself; the foundation's pointer to it needs a line only when the boot has not arrived.
    const rfcLine = direction.includes("Desk RFC:") ? "" : `\n\nDesk RFC: ${rfcPath}`;
    const output = `${direction}${settings ? `\n\n${settings}` : ""}${memory ? `\n\n${memory}` : ""}\n\n${plainLanguagePointer()}${sharedComputerRule()}${workerPointer}\n\n${foundation}${rfcLine}`;
    emit(output);
  } catch {
    emit([settings, memory, `desk worker boot — the Desk foundation could not be read from ${foundationPath}. Desk runs its own boot; its result comes with your first Desk tool reply, and desk:session-start explains it. ${BOOT_STAND_DOWN}`, sharedComputerRule().trimEnd()].filter(Boolean).join("\n\n"));
  }
})();
