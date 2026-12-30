"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
// Loaded only when a worker starts: the Stop hook runs after every turn.
const compatibleNode = (options) => require("../compatible-node.cjs").compatibleNode(options);
const ownRoot = path.resolve(__dirname, "..", "..");
const headless = (env) => { try { return require("../../mcp/src/factory/headless-flag.cjs").isHeadlessFactorySession(env); } catch { const v = String(env?.DESK_FACTORY_HEADLESS ?? ""); return v !== "" && v !== "0"; } };
const proofRun = (env) => { try { return require("../../mcp/src/factory/headless-flag.cjs").isProofFactorySession(env); } catch { const v = String(env?.DESK_FACTORY_PROOF ?? ""); return v !== "" && v !== "0"; } };
const { limitWorker, startDetached } = require("./detach-worker.cjs");
const MAX_INPUT = 1024 * 1024;
// The stable code printed when a session's facts could not be handed to the worker.
const FACTS_NOT_RECORDED = "facts_not_recorded";

async function readInput(stream, timeoutMs = 150) {
  return new Promise((resolve) => {
    let bytes = 0;
    const chunks = [];
    const finish = (value) => {
      clearTimeout(timer);
      stream.removeAllListeners("data");
      stream.removeAllListeners("end");
      stream.removeAllListeners("error");
      stream.pause();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    stream.on("data", (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_INPUT) finish(null);
      else chunks.push(Buffer.from(chunk));
    });
    stream.once("error", () => finish(null));
    stream.once("end", () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        finish(value !== null && typeof value === "object" && !Array.isArray(value) ? value : null);
      } catch {
        finish(null);
      }
    });
  });
}

// factory.js loads Desk's MCP code, so it runs in a Node that satisfies the
// MCP's engines range, never simply in the hook's own Node. With none
// installed nothing starts, and the retained marker is the retry path.
async function launch(script, args, env, resolveNode = compatibleNode) {
  const { node } = resolveNode({ env });
  if (!node) return;
  await new Promise((resolve, reject) => {
    const child = spawn(node, [script, ...args], { detached: true, stdio: "ignore", windowsHide: true, env });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

// How long the Stop hook may spend finding install sources before it names none.
const SOURCE_BUDGET_MS = 400;

// A Codex thread spawned by another thread is not a session. SessionEnd never fires for one, but a payload or rollout that names a parent is refused anyway.
function childThread(payload, log) {
  if (payload.parent_thread_id || payload.source?.subagent) return true;
  try {
    const fd = fs.openSync(log, "r");
    try {
      const buffer = Buffer.alloc(65536);
      const text = buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
      const meta = JSON.parse(text.split("\n")[0])?.payload;
      return Boolean(meta?.parent_thread_id || meta?.source?.subagent);
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

async function runHook({ host, payload, env = process.env, pluginRoot = ownRoot, launch: start = launch, supportsFinalize } = {}) {
  try {
    // A headless evaluator session is never captured: no marker, no derive.
    if (headless(env)) return "headless";
    const [{ absolutePath, readSmallText, validMarker }, { ENUMS, PATTERNS, isPlainObject }] = await Promise.all([
      import("../../mcp/src/factory/marker.js"), import("../../mcp/src/factory/schema.js"),
    ]);
    if (!["claude", "copilot", "codex"].includes(host) || !isPlainObject(payload)) return "invalid";
    const claude = host === "claude";
    const codex = host === "codex";
    // Codex fires only SessionEnd, root thread only (openai/codex 60947e2, codex-rs/core/src/hook_runtime.rs#L471-L499). Its stdin is session_id, transcript_path (the rollout, or null), cwd, hook_event_name and reason (codex-rs/hooks/src/schema.rs#L512-L523).
    const event = claude || codex ? payload.hook_event_name : Object.hasOwn(payload, "stopReason") ? "agentStop" : Object.hasOwn(payload, "reason") ? "sessionEnd" : null;
    if (!(codex ? ["SessionEnd"] : claude ? ["Stop", "SessionEnd"] : ["agentStop", "sessionEnd"]).includes(event)) return "invalid";
    const id = claude || codex ? payload.session_id : payload.sessionId;
    if (typeof id !== "string" || !PATTERNS.sessionId.test(id) || !absolutePath(payload.cwd)) return "invalid";
    const home = env.HOME || os.homedir();
    const log = claude || codex ? payload.transcript_path : path.join(env.COPILOT_HOME || path.join(home, ".copilot"), "session-state", id, "events.jsonl");
    if (!absolutePath(log)) return "invalid";
    if (codex && childThread(payload, log)) return "invalid";
    const [{ resolveHookDeskRoot }, outbox, { resolveStore }, cli] = await Promise.all([
      import("../../mcp/scripts/resolve-desk-root.js"), import("../../mcp/src/factory/outbox.js"), import("../../mcp/src/factory/store-route.js"), import("../../mcp/scripts/factory.js"),
    ]);
    // On Copilot, the payload's cwd: the folder the server records for the session (copilot-session.js), so both pick the same desk.
    // Copilot 1.0.12 and later also set CLAUDE_PROJECT_DIR for plugin hooks; older ones do not.
    const { root: deskRoot } = resolveHookDeskRoot({ env, cwd: payload.cwd, hostProjectRoot: claude || codex ? env.CLAUDE_PROJECT_DIR : payload.cwd });
    if (deskRoot === null) return "unavailable";
    const { metadata } = require("../../mcp/src/factory/plugin-sources.cjs");
    const { plugins, dirs, incomplete } = metadata({ host, pluginRoot, home, env, readSmallText, PATTERNS, sourceDeadline: performance.now() + SOURCE_BUDGET_MS });
    const ended = event === "SessionEnd" || event === "sessionEnd";
    const at = !claude && Number.isSafeInteger(payload.timestamp) && payload.timestamp >= 0 ? new Date(payload.timestamp).toISOString() : new Date().toISOString();
    const agency = path.join(home, ".local", "agency", "plugins", "sessions") + path.sep;
    let routing = resolveStore({ deskRoot, pluginDirs: dirs, read: (file) => readSmallText(file) });
    const { improvementPerson } = await import("../../mcp/src/desk/improvement-person.js");
    let person;
    try { person = await improvementPerson({ deskRoot, env }); } catch { /* no positive person */ }
    if (incomplete && routing.source !== "desk") routing = { store: null, source: "invalid_declaration", warnings: routing.warnings };
    const marker = {
      schema_version: 1, host: claude ? "claude-code" : codex ? "codex-cli" : "copilot-cli", session_id: id,
      log_path: log, cwd: payload.cwd, desk_root: deskRoot,
      end_reason: ended ? ENUMS.endReason.includes(payload.reason) ? payload.reason : "other" : null,
      ended_at: ended ? at : null, plugins, updated_at: new Date().toISOString(),
      entrypoint: claude || codex ? "unknown" : path.resolve(pluginRoot).startsWith(agency) ? "launcher" : "cli",
      // DESK_PERSON as given (a value that is not an alias makes the marker invalid), else the person the tool server writes
      // as (improvement-person.js uses its resolver), so derive reads this member's cards.
      person_prefix: env.DESK_PERSON ? `desks/${env.DESK_PERSON.trim()}` : person?.status === "ok" && /^(?:desks\/[A-Za-z0-9][A-Za-z0-9_-]{0,63})?$/u.test(person.personPrefix) ? person.personPrefix : "",
      routing,
    };
    if (!validMarker(marker)) return "invalid";
    // A turn's capture runs detached, so it can land after the session's end is recorded (a session that ends right after a turn,
    // as every `-p` run does). It must never undo that end: the write lands only on the record that was read, and a capture with
    // no end keeps the end already recorded. Later activity in a resumed session still reopens it when derived (session-lifetime).
    // Only a missing record has no end: a record that exists but cannot be read or checked (a failed Windows permission step, a file
    // that changed under the read) may hold one, so that capture leaves it as it is.
    // A proof run marks its own session (`DESK_FACTORY_PROOF`). The mark is kept on the record, so a later write without the variable keeps it too.
    let proof;
    let kept = false;
    await outbox.updateMarker(env, `${marker.host}-${id}.json`, (recorded) => {
      proof = proofRun(env) || recorded?.proof === true;
      // Only the proof mark overrides a record that exists: an unreadable one may hold an end already recorded, so it stays as it is.
      kept = !ended && !proof && recorded === undefined;
      if (kept) return null;
      return {
        ...marker,
        ...(proof ? { proof: true } : {}),
        ...(!ended && recorded?.ended_at ? { end_reason: recorded.end_reason, ended_at: recorded.ended_at } : {}),
      };
    }, { deskRoot });
    // A proof session is never derived, flushed or counted, so nothing else starts for it.
    if (proof) return "proof";
    // Codex gives SessionEnd at most 3 s (codex-rs/hooks/src/events/session_end.rs#L20-L24), so this hook only records the marker; the next session-start sweep derives it.
    if (codex) return "written";
    const scope = person?.status === "ok" ? { deskRoot, personPrefix: person.personPrefix } : null;
    const workerEnv = { ...env };
    if (scope === null) delete workerEnv.DESK_FACTORY_LOOP_SCOPE;
    else workerEnv.DESK_FACTORY_LOOP_SCOPE = JSON.stringify(scope);
    const script = path.join(ownRoot, "mcp", "scripts", "factory.js");
    // One Node search per hook run, however many jobs it starts.
    let resolved;
    const resolveOnce = (options) => (resolved ??= compatibleNode(options));
    if (ended) {
      const root = await outbox.factoryStateRoot(env);
      await start(script, ["derive", "--marker", path.join(root, "markers", `${marker.host}-${id}.json`), "--wait-quiet", "30000"], env, resolveOnce);
    } else if ((await import("../../mcp/src/runtime/push-hold.js")).pushesHeld(env, claude ? undefined : id)) {
      // Finalizing sends the finished job's facts. The request waits for a session that may send.
      return kept ? "kept" : "written";
    } else if (supportsFinalize ?? cli.SUPPORTED_COMMANDS.includes("finalize")) {
      const jobs = await outbox.listFinalizeJobs(env);
      for (const job of jobs) await start(script, ["finalize", "--job", job], workerEnv, resolveOnce);
      // A finalize run starts the loop worker itself once it has derived the job's sessions; with none pending, the end of a turn
      // starts it when the evaluator step is due (a request newer than its last run, or requests waiting past its gap), or when a task context evaluation is due.
      if (jobs.length === 0) await kickAtTurnEnd(workerEnv, start, resolveOnce, scope);
    }
    return kept ? "kept" : "written";
  } catch {
    // Accounting remains fail-open. The separate wrapper reply check never changes these markers.
    return "unavailable";
  }
}

// Starts the loop launcher (hooks/loop-start.cjs) through the same detached launch as every other hook job, only when evaluate-kick.js says the evaluator step is due.
async function kickAtTurnEnd(env, start, resolveOnce, scope) {
  const { kickLoop } = await import("../../mcp/src/factory/evaluate-kick.js");
  await kickLoop(env, { scope, spawn: async (_node, args, options) => {
    await start(args[0], args.slice(1), options.env, resolveOnce);
    return {};
  } });
}

// The capture (marker, finalize jobs, loop kick) never changes the host's answer and can take longer than the host's hook timeout on a
// loaded machine, so it runs detached and the hook exits at once (see detach-worker.cjs).
async function startCapture(host, input, entry, env = process.env) {
  if (headless(env)) return;
  const payload = await readInput(input);
  const started = payload !== null && await startDetached(entry, [host, "--factory-worker", "--detached"], payload, { env });
  if (!started) process.stderr.write(`[desk-factory] ${FACTS_NOT_RECORDED}\n`);
}

// The command line of the entry file `hooks/factory-end.cjs`, which a host registers and the detached worker process runs again.
function main(entry, argv = process.argv, stdin = process.stdin) {
  const worker = argv[3] === "--factory-worker";
  if (worker) limitWorker();
  const work = worker
    ? readInput(stdin, 5000).then((payload) => runHook({ host: argv[2], payload }))
    : startCapture(argv[2], stdin, entry);
  work.then(() => process.exit(0), () => process.exit(0));
}

module.exports = { readInput, runHook, launch, main };
