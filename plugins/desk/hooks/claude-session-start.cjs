#!/usr/bin/env node
"use strict";

// Runs the newest Desk release on disk when this session started on an older one (lib/current-release.cjs).
if (require("./lib/current-release.cjs").delegate(__filename)) return;

// desk worker: what Claude Code's SessionStart hook runs. The host's own shell starts it through session-start.sh (hooks.json), never
// a bare `bash`: on Windows that resolves through PATH, and a standard user can have the WSL relay bash.exe first with no distro
// installed, where it exits 1. Foundation plus bounded local boot checks; repairs run detached. MUST always exit 0, because a nonzero
// SessionStart hook blocks the session from starting. It keeps to Node 16 syntax, and loads Desk's modules with dynamic
// import() inside try/catch, so an older Node still prints the fallback line and exits 0.

const fs = require("node:fs");
const path = require("node:path");

// How long the hook may keep running after its output is written, for cancelled children to close.
const EXIT_GRACE_MS = 500;
// The longest startup text Claude Code shows whole.
const SHOWN_WHOLE_CHARS = 10000;
const { pathToFileURL } = require("node:url");

const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, "..");
const foundationPath = process.argv[2] || `${pluginRoot}/skills/using-desk/SKILL.md`;
const BOOT_STAND_DOWN = "The boot's instructions are for the operator's session: a child agent with a bounded brief, or a session the operator told not to boot, follows its brief and ignores them.";

// A shell command substitution strips trailing newlines; the output this hook replaces was built from such substitutions.
function stripTrailingNewlines(text) {
  return text.replace(/\n+$/u, "");
}

// Ask the MCP server's own resolver which desk this session binds and let it compose the startup line, so the hook and the
// server can never disagree. It honours the Claude project folder when it is a desk, the saved binding, $DESK and the home
// fallbacks, names where the root came from, and with the boot checks adds one "Desk boot pre-checks:" line only when a
// check has something to say. An empty answer means the resolver could not load or run.
async function startupDirection() {
  try {
    const { main } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "scripts", "resolve-desk-root.js")).href);
    let text = "";
    await main({ argv: ["--startup-line", "--boot-checks"], env: process.env, write: (chunk) => { text += chunk; } });
    return stripTrailingNewlines(text);
  } catch {
    return "";
  }
}

// The pointer to the on-demand Plain Language skill, with its blank line; a copy of the hook without the library adds nothing.
function plainLanguagePointer() {
  try { return `${require("./lib/child-agent.cjs").PLAIN_LANGUAGE_POINTER}\n\n`; } catch { return ""; }
}

// How to stop only this session's own processes, with its blank line; a copy of the hook without the library adds nothing.
function sharedComputerRule() {
  try { return `${require("./lib/shared-computer.cjs").SHARED_COMPUTER_RULE}\n\n`; } catch { return ""; }
}

function toolsLate() {
  try { return `${require("../mcp/src/runtime/tools-late.cjs").TOOLS_LATE} `; } catch { return ""; }
}

function contextJson(additionalContext, input) {
  const systemMessage = input?.source === "startup" && !input.agent_type
    ? 'Desk is loaded without a selected agent. Start with claude --agent desk:worker or set "agent": "desk:worker" in your Claude user settings.'
    : undefined;
  return JSON.stringify({ systemMessage, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } });
}

// How to keep Desk's own saves from being pushed, or that they already are kept (mcp/src/runtime/push-hold.js).
async function pushHoldSection() {
  try {
    const { pushHoldLine } = await import("../mcp/src/runtime/push-hold.js");
    return `${pushHoldLine(process.env)}\n\n`;
  } catch {
    return "";
  }
}

async function sessionInput() {
  try { return await require("./lib/claude-tool-updates.cjs").sessionInput(); } catch { return {}; }
}

async function toolUpdateSection(input) {
  try { return await require("./lib/claude-tool-updates.cjs").toolUpdates(pluginRoot, input); } catch { return ""; }
}

function emit(additionalContext, input) {
  // A host that closes its end of the pipe early would raise an uncaught EPIPE and fail the hook; the hook has nothing left to do then.
  process.stdout.on("error", () => {});
  // The host waits for this process to end, not for its output: once the output is written, nothing left running (a
  // check past its budget, a migration block being stopped) may hold it for long. Cancelled children get a moment to close
  // first; the timer does not itself keep the process alive. Every repair and delivery it started is detached.
  process.stdout.write(`${contextJson(additionalContext, input)}\n`, () => setTimeout(() => process.exit(0), EXIT_GRACE_MS).unref());
}

// Claude Code saves a hook's additionalContext to a file and shows the agent only a 2 KB preview once it passes 10,000 characters, and the foundation alone is most of that budget; so the hook carries only the head of the boot (its status, what needs the operator, the notes) and the rest comes with the first Desk tool reply.
const BOOT_HEAD_CHARS = 1500;
// The wait for the boot ends this long after the hook's process started, or sooner when the machine was slow to start it (lib/staged-answer.cjs).
const BOOT_WAIT_UNTIL_MS = 7000;

// Starts the session's boot (a new session in this folder, so afresh) and waits for it within the hook's budget. The boot runs
// detached and its result is also delivered, once, by the first Desk tool reply (mcp/src/runtime/startup-boot.js). Never throws.
async function bootSection() {
  try {
    const boot = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "runtime", "startup-boot.js")).href);
    const { claudeBootRoot } = await import(pathToFileURL(path.join(pluginRoot, "mcp", "src", "util", "startup-direction.js")).href);
    const folder = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    if (!boot.autoBootEnabled(process.env) || claudeBootRoot({ env: process.env }) === null) return "";
    // On Windows a hook that starts the boot holds the host's pipe open until it ends; the Desk server starts it with the first tool reply.
    if (process.platform === "win32") return boot.WINDOWS_BOOT_LINE;
    const key = boot.bootKey({ folder: process.env.CLAUDE_PROJECT_DIR });
    if (key === null) return "";
    const { paths } = boot.startBoot({ key, folder, env: process.env, fresh: true });
    if (paths === null) return boot.BOOT_WARNING;
    const result = await boot.awaitBoot({ paths, waitMs: Math.max(0, require("./lib/staged-answer.cjs").readyWithin(BOOT_WAIT_UNTIL_MS) - performance.now()) });
    if (result.boot !== null) {
      const context = boot.bootContext({ boot: result.boot, maxChars: BOOT_HEAD_CHARS });
      return context.whole && !(require("./lib/staged-answer.cjs").willBeRead() && boot.claimDelivery(paths)) ? "" : context.text;
    }
    if (result.reason === "ended") return boot.CHECK_BOOT_LINE;
    return result.reason === "running" ? boot.pendingBootLine({ seconds: boot.bootAgeSeconds(paths) }) : "";
  } catch {
    return "";
  }
}

(async () => {
  try {
    // A headless evaluator session gets no startup output and starts nothing (mcp/src/factory/headless-flag.cjs); a missing rule file falls back to the same exact comparison.
    try { if (require("../mcp/src/factory/headless-flag.cjs").isHeadlessFactorySession(process.env)) return; } catch { const v = String(process.env.DESK_FACTORY_HEADLESS ?? ""); if (v !== "" && v !== "0") return; }
    // A Node older than Desk needs, with no newer one installed: say what to install and that a new session is needed.
    let nodeRequired = "";
    try { nodeRequired = require("./lib/node-required.cjs").nodeRequiredLine(); } catch { /* a check that cannot load never blocks the session */ }
    if (nodeRequired) {
      emit(`${nodeRequired}\n\n${sharedComputerRule()}`.trimEnd());
      return;
    }
    let foundation;
    try {
      foundation = stripTrailingNewlines(fs.readFileSync(foundationPath, "utf8"));
    } catch {
      emit(`desk worker boot — the Desk foundation could not be read from ${foundationPath}. Desk runs its own boot; its result comes with your first Desk tool reply, and desk:session-start explains it. ${BOOT_STAND_DOWN}\n\n${sharedComputerRule()}`.trimEnd());
      return;
    }
    // The foundation points at the RFC through this line: the installed copy, which the agent can open from any repository.
    // A Windows plugin root keeps its backslash separators, so the separator follows the root's own spelling.
    const sep = pluginRoot.includes("\\") ? "\\" : "/";
    const rfc = `Desk RFC: ${pluginRoot}${sep}docs${sep}agentic-engineering-v3-rfc.md`;
    // When the rest is late, the agent gets this much (session-start.sh).
    const soFar = (updates) => require("./lib/staged-answer.cjs").answerSoFar(contextJson(`${updates}Desk's startup was still running when this session started. Call desk_status for the boot's result before you say anything about the desk's state. ${toolsLate()}${BOOT_STAND_DOWN}\n\n${foundation}\n\n${plainLanguagePointer()}${sharedComputerRule()}${rfc}\n`));
    soFar("");
    // Read the input first: the work below can hold up this process for longer than the read waits.
    const input = await sessionInput();
    const bootResult = bootSection();
    const updates = toolUpdateSection(input).then((text) => {
      if (text) soFar(text);
      return text;
    });
    let direction = await startupDirection();
    if (!direction) {
      direction = `Desk startup: Desk could not resolve its root in this hook, so the hook did not start the boot. Desk starts it with your first Desk tool reply; desk_status reports the root Desk actually bound. ${BOOT_STAND_DOWN}`;
    }
    const bootText = await bootResult;
    // Keep any changed inputs in the preview, ahead of the boot and the foundation.
    const opening = `${await updates}${direction}\n\n${await pushHoldSection()}${bootText ? `${bootText}\n\n` : ""}`;
    const closing = `\n\n${plainLanguagePointer()}${sharedComputerRule()}${rfc}\n`;
    const whole = `${opening}${foundation}${closing}`;
    // Past this length Claude Code shows only the first 2 KB, which would hide the foundation and everything after it. Pointing to the foundation keeps the rest in view.
    emit(whole.length <= SHOWN_WHOLE_CHARS ? whole : `${opening}Read ${foundationPath} before anything else. It is Desk's foundation, left out here to keep this text short enough to show.${closing}`, input);
  } catch {
    // Nothing may fail a session start.
  } finally {
    process.exitCode = 0;
  }
})();
