#!/usr/bin/env node
"use strict";

// Runs the newest Desk release on disk when this session started on an older one (lib/current-release.cjs).
if (require("./lib/current-release.cjs").delegate(__filename)) return;

// Copilot userPromptSubmitted: hands the model the session boot's result as context beside the message. Copilot weighs sessionStart
// context lightly (boot acceptance rounds F and G), and it runs this hook before sessionStart on a new session, so this hook starts
// the boot itself (mcp/src/runtime/startup-boot.js), waits for it within its budget and delivers it once; the sessionStart hook and
// the first Desk tool reply deliver it when it was not ready here. In a folder that resolves to no usable desk, or with the boot turned off, the first prompt
// gets only the lines every session needs. A boot already delivered and any failure answer `{}`; it always exits 0. It also hands over the note the session's last turn left at its end (lib/turn-end-note.cjs).

// The hook's limit is 11 s (copilot-hooks.json); the boot takes 3 to 10 s on a busy machine and has a 15 s budget of its own, so a slow one finishes later and is delivered then.
// The wait ends this long after the hook's process started, so a slow Node start shortens the wait instead of overrunning the limit.
const WAIT_UNTIL_MS = 8000;

// Copilot reads the answer only once this process has ended, and throws it away when it stops the hook at its limit. So what is given
// once per session is recorded as given on the way out: a hook stopped before then leaves it all for the next prompt.
function answer(sessionId, context = null, given = []) {
  let note = null;
  try { note = require("./lib/turn-end-note.cjs").takeNote(process.env, sessionId); } catch { /* A note is never worth a failed prompt. */ }
  const parts = [context, note].filter(Boolean);
  process.stdout.write(parts.length === 0 ? "{}\n" : `${JSON.stringify({ additionalContext: parts.join("\n\n") })}\n`);
  process.once("exit", () => { for (const record of given) record(); });
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", async () => {
  try {
    // A headless evaluator session gets no boot and claims nothing (mcp/src/factory/headless-flag.cjs); a missing rule file falls back to the same exact comparison.
    let headless;
    try { headless = require("../mcp/src/factory/headless-flag.cjs").isHeadlessFactorySession(process.env); } catch { const v = String(process.env.DESK_FACTORY_HEADLESS ?? ""); headless = v !== "" && v !== "0"; }
    if (headless) {
      process.stdout.write("{}\n");
      return;
    }
    const payload = JSON.parse(input);
    const { sessionId, cwd } = payload;
    // A subagent's brief is its instruction: it gets one short line, once, and no boot of its own.
    const { PLAIN_LANGUAGE_POINTER, CHILD_AGENT_LINE, isChildAgentInput } = require("./lib/child-agent.cjs");
    if (isChildAgentInput(payload)) {
      const { canBootDirect: canTell, markBootDirected: markTold } = await import("../mcp/src/runtime/copilot-session.js");
      const child = { sessionId, env: process.env };
      const tell = canTell(child);
      process.stdout.write(tell ? `${JSON.stringify({ additionalContext: CHILD_AGENT_LINE })}\n` : "{}\n");
      if (tell) process.once("exit", () => markTold(child));
      return;
    }
    const { SHARED_COMPUTER_RULE } = require("./lib/shared-computer.cjs");
    const boot = await import("../mcp/src/runtime/startup-boot.js");
    const { copilotBootRoot } = await import("../mcp/src/util/startup-direction.js");
    const { canBootDirect, markBootDirected } = await import("../mcp/src/runtime/copilot-session.js");
    // Given once, on the first prompt, with or without a desk: Copilot weighs sessionStart lightly, and older builds emit no instruction
    // update from it even when it already claimed the boot. Its claim is apart from the boot's, for a desk bound after the first prompt.
    const given = [];
    const once = (what) => {
      const claim = { sessionId, what, env: process.env };
      if (!canBootDirect(claim)) return false;
      given.push(() => markBootDirected(claim));
      return true;
    };
    const everySession = () => once("lines") ? `${PLAIN_LANGUAGE_POINTER}\n\n${SHARED_COMPUTER_RULE}` : "";
    const sessionFolder = typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
    const key = boot.bootKey({ sessionId });
    if (key === null || !boot.autoBootEnabled(process.env) || copilotBootRoot({ env: process.env, sessionFolder }) === null) {
      answer(sessionId, everySession(), given);
      return;
    }
    if (process.platform === "win32") {
      // A hook that starts the boot holds the host's pipe open for as long as the boot runs; the Desk server starts it instead.
      answer(sessionId, [once("boot") ? boot.WINDOWS_BOOT_LINE : "", everySession()].filter(Boolean).join("\n\n"), given);
      return;
    }
    const { paths } = boot.startBoot({ key, folder: sessionFolder, sessionId, env: process.env });
    const parts = [];
    let pending = false;
    if (paths !== null && !boot.wasDelivered(paths)) {
      const result = await boot.awaitBoot({ paths, waitMs: Math.max(0, WAIT_UNTIL_MS - performance.now()) });
      if (result.boot !== null) {
        parts.push(boot.bootContext({ boot: result.boot }).text);
        given.push(() => boot.claimDelivery(paths));
      } else if (result.reason === "running") {
        pending = true;
      }
    }
    const first = once("boot");
    if (pending && first) parts.push(boot.pendingBootLine({ seconds: boot.bootAgeSeconds(paths) }));
    answer(sessionId, [...parts, everySession()].filter(Boolean).join("\n\n"), given);
  } catch {
    process.stdout.write("{}\n");
  }
});
