"use strict";

// Copilot postToolUse safety-net check (#2375): when an unattended or autopilot coordinator spawns >=2 parallel lanes
// (background `task` subagents and/or coordinated app children) without an active session safety-net automation, prompts
// attachment once (atomically deduplicated across concurrent hook processes), flags watchdog cadences (<30m), watchdog
// prompt phrasing, and consecutive read-only scheduled wakes, reconciles attachment and clears, and emits one
// terminal-cleanup reminder only when every tracked lane has positive terminal evidence.
// Host-capability-aware, fail-open, read-only toward host APIs (never schedules or blocks from a hook).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { UUID, matchesCopilotSession, isScheduledWake, createWakeTracker, nextWakeSeq, recordWakeTool, activeSessionWake } = require("./wake-state.cjs");
const { sessionSetup, expectedSetup, firstReplyProblem } = require("../../mcp/src/runtime/successor-setup.cjs");

const TAG = "[DESK_SAFETY_NET]";
const MAX_STDIN = 262144;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_LINE = 2 * 1024 * 1024;
const LANE_THRESHOLD = 2;
const MIN_SAFETY_NET_MINUTES = 30;
const NOOP_WAKE_THRESHOLD = 2;
const CHILD_TOOLS = new Set(["create_session", "open_issue_session", "open_pr_session"]);
const WATCHED_TOOLS = new Set(["task", "create_session", "open_issue_session", "open_pr_session", "read_agent", "get_session", "get_sessions_status", "save_session_automation", "get_session_automation"]);
const READ_ONLY_WATCHED_TOOLS = new Set(["read_agent", "get_session", "get_sessions_status", "get_session_automation"]);
const MUTATING_WAKE_TOOLS = new Set([
  "create_session", "open_issue_session", "open_pr_session", "task",
  "edit", "create", "bash", "powershell", "Bash", "PowerShell",
  "send_session_message", "relay_user_message", "write_agent",
  "archive_session", "create_pull_request", "create_issue",
  "reply_to_review_thread", "reply_and_resolve_review_thread",
  "answer_session_input", "respond_to_session_plan_v2",
]);
const DESK_WRITE_TOOLS = new Set([
  "task_create", "task_update", "task_archive", "task_focus", "task_signoff",
  "track_create", "track_update", "friction_add", "lesson_add", "desk_save",
  "note", "improvement_open", "improvement_next", "improvement_update",
]);
const UNATTENDED_INTENT = /\b(?:overnight|logging off|stepping away|go to sleep|going to bed|unattended|while i(?:'m| am) away|autonomous(?:ly)?)\b/iu;
const NO_SCHEDULE = /\b(?:no safety[- ]?net|don['’]?t schedule|do not schedule|no schedule|no (?:session )?automation|stop scheduling|without a safety[- ]?net|skip(?:ping)? (?:the )?safety[- ]?net|don['’]?t attach a safety[- ]?net|stop coordinating|stop all lanes)\b/iu;
const ALLOW_SCHEDULE = /\b(?:attach|set|add|enable|use|turn on)\s+(?:a\s+|the\s+)?(?:safety[- ]?net|session automation|schedule)\b/iu;
const NEGATED_WATCHDOG = /\b(?:not|never|no|avoid|don['’]?t\s+\w+)\s+(?:(?:be|act\s+as|run\s+as|send|emit|post|log|become|rot\s+into)\s+)?(?:a\s+|an\s+)?(?:(?:passive|idle|frozen|polling|periodic|all[- ]green|status)\s+){0,2}(?:watchdog|heartbeat|poll(?:ing)?|peek(?:ing)?)\b/giu;
const PASSIVE_TIMER_PHRASE = /\b(?:check status and report|go back to sleep|wait for the next (?:wake|tick))\b/iu;
const WATCHDOG_PHRASE = /\b(?:watchdog|heartbeat|poll(?:ing)?|peek(?:ing)?|check status and report|wait for the next (?:wake|tick)|go back to sleep)\b/iu;
const RECOVERY_ACTION_PHRASE = /\b(?:recover(?:y|ing)?|launch(?:ing)?|refill(?:ing)?|restart(?:ing)?|resume|resuming|fix(?:ing)?|repair(?:ing)?|merge|merging|land(?:ing)?|ship(?:ping)?|spawning|spawn|start(?:ing)?|dispatch(?:ing)?|re-?queue|escalat(?:e|ing)|unblock(?:ing)?|act(?:ing)?\s+immediately|take\s+action)\b/iu;
const SHORT_POLL_FRAMING = /\bevery\s+(?:[1-9]|1\d|2\d)\s*(?:m|min(?:ute)?s?)\b|\b(?:[1-9]|1\d|2\d)\s*(?:m|min(?:ute)?)\s+(?:poll|tick|watchdog|heartbeat|check)\b/iu;
const TERMINAL_AGENT = new Set(["completed", "failed", "cancelled", "canceled"]);
const TERMINAL_CHILD = new Set(["idle", "completed", "done", "archived", "failed", "cancelled", "canceled"]);

const text = value => typeof value === "string";
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);

function safeKey(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 80);
}

function isMutatingWakeTool(name, args) {
  if (!text(name)) return false;
  if (MUTATING_WAKE_TOOLS.has(name)) return true;
  if (name === "save_session_automation") return plain(args) && args.clear === true;
  const bare = name.replace(/^(?:mcp__desk__|desk-)/u, "");
  return DESK_WRITE_TOOLS.has(bare);
}

function shortWatchdogMinutes(args) {
  if (!plain(args) || args.clear === true) return null;
  const interval = text(args.interval) ? args.interval.toLowerCase() : null;
  if (interval !== null && interval !== "minutes") return null;
  if (args.every_minutes === undefined || args.every_minutes === null || args.every_minutes === "") return null;
  const minutes = Number(args.every_minutes);
  return Number.isFinite(minutes) && minutes > 0 && minutes < MIN_SAFETY_NET_MINUTES ? minutes : null;
}

function hasWatchdogPrompt(prompt, shortCadence) {
  if (!text(prompt) || !prompt.trim()) return false;
  const cleaned = prompt.replace(NEGATED_WATCHDOG, " ");
  if (PASSIVE_TIMER_PHRASE.test(cleaned)) return true;
  if (!WATCHDOG_PHRASE.test(cleaned)) return false;
  return !RECOVERY_ACTION_PHRASE.test(cleaned) || shortCadence || SHORT_POLL_FRAMING.test(cleaned);
}

function parseJson(value) {
  if (plain(value)) return value;
  if (!text(value) || value.length > 65536) return null;
  try { const parsed = JSON.parse(value); return plain(parsed) ? parsed : null; } catch { return null; }
}

function resultText(content) {
  if (Array.isArray(content)) content = content.filter(x => x?.type === "text").map(x => x.text).join("");
  return text(content) ? content : plain(content) ? JSON.stringify(content) : "";
}

function stateDir(env, sessionId) {
  const home = env.HOME || os.homedir();
  const base = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(home, ".local", "state");
  return path.join(base, "ouroboros-skills", "desk", "safety-net", sessionId);
}

// Kernel-atomic O_CREAT|O_EXCL marker so concurrent postToolUse hooks for parallel tool spawns prompt at most once.
function claimOnce(env, sessionId, key) {
  try {
    const dir = stateDir(env, sessionId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(path.join(dir, `${key}.lock`), "wx", 0o600);
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

function extractId(raw, keys) {
  const obj = parseJson(raw);
  if (obj) {
    for (const key of keys) if (text(obj[key]) && obj[key].trim()) return obj[key].trim();
  }
  const str = resultText(raw);
  for (const key of keys) {
    const m = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"|\\b${key}\\s*[:=]\\s*([\\w-]+)`, "iu").exec(str);
    if (m) return (m[1] || m[2]).trim();
  }
  return null;
}

function readStatus(raw) {
  const obj = parseJson(raw);
  if (obj) {
    const s = obj.status ?? obj.activity ?? obj.state;
    if (text(s)) return s.toLowerCase();
  }
  const m = /\b(?:status|activity)\s*[:=]\s*"?([a-z_]+)"?/iu.exec(resultText(raw));
  return m ? m[1].toLowerCase() : null;
}

function applyToolComplete(s, { toolCallId, name, args, seq, failed, content, eventTime }) {
  if (!failed && isMutatingWakeTool(name, args)) {
    if (s.activeWake) s.activeWake.acted = true;
    s.consecutiveNoOpWakes = 0;
  }
  if (name === "save_session_automation" || name === "get_session_automation") {
    if (failed) { s.capability = "unavailable"; return; }
    s.capability = "available";
    const outcome = recordWakeTool(s.wake, { name, clear: plain(args) && args.clear === true, card: null, seq, eventTime, value: parseJson(content) });
    if (outcome.kind === "saved") s.episodeSafetyNetId = outcome.id;
    else if (outcome.kind === "cleared" || outcome.kind === "inactive") s.episodeSafetyNetId = null;
    else if (outcome.kind === "confirmed" && s.episodeSafetyNetId && s.episodeSafetyNetId !== outcome.id) s.episodeSafetyNetId = null;
    return;
  }
  if (failed) return;
  if (name === "task" && plain(args) && args.mode === "background") {
    const id = extractId(content, ["agent_id", "agentId"]) ?? toolCallId;
    if (!s.subagents.has(id)) s.subagents.set(id, { done: false, callId: toolCallId });
    return;
  }
  if (CHILD_TOOLS.has(name) && !(plain(args) && args.detached === true)) {
    const id = extractId(content, ["project_session_id", "session_id", "sessionId", "id"]) ?? toolCallId;
    if (!s.children.has(id)) s.children.set(id, { done: false });
    return;
  }
  if (name === "read_agent" && plain(args) && text(args.agent_id)) {
    const entry = s.subagents.get(args.agent_id);
    const status = readStatus(content);
    if (entry && status && TERMINAL_AGENT.has(status)) entry.done = true;
    return;
  }
  if (name === "get_session" && plain(args) && text(args.project_session_id)) {
    const entry = s.children.get(args.project_session_id);
    const status = readStatus(content);
    if (entry && status && TERMINAL_CHILD.has(status)) entry.done = true;
    return;
  }
  if (name === "get_sessions_status") {
    const parsed = parseJson(content);
    const list = Array.isArray(parsed?.sessions) ? parsed.sessions : Array.isArray(parsed?.items) ? parsed.items : [];
    for (const item of list) {
      if (!plain(item)) continue;
      const id = text(item.id) ? item.id : text(item.project_session_id) ? item.project_session_id : null;
      const status = text(item.status) ? item.status.toLowerCase() : text(item.activity) ? item.activity.toLowerCase() : null;
      if (id && status && s.children.has(id) && TERMINAL_CHILD.has(status)) s.children.get(id).done = true;
    }
  }
}

function advanceEpisode(s) {
  const total = s.subagents.size + s.children.size;
  if (total === 0) return;
  const open = [...s.subagents.values()].filter(x => !x.done).length + [...s.children.values()].filter(x => !x.done).length;
  if (open === 0 && s.episodeSafetyNetId === null && s.episodeCleared) {
    s.episode += 1;
    s.subagents.clear();
    s.children.clear();
    s.episodeCleared = false;
    s.promptedEpisode = false;
  }
}

function foldEvent(s, e, sessionId, cwd, eventTime) {
  const d = e.data ?? {};
  if (e.agentId || d.agentId || d.parentToolCallId) return;
  if (e.type === "session.start" || e.type === "session.resume") s.envelope = matchesCopilotSession(e, s.envelope, sessionId, cwd);
  if (e.type === "session.tool_baseline" && Array.isArray(d.tools)) {
    const hasSave = d.tools.some(item => plain(item) && text(item.name) && /(?:^|[^a-z_])save_session_automation$/u.test(item.name));
    s.capability = hasSave ? "available" : "unavailable";
  }
  if (e.type === "session.mode_changed" && text(d.newMode)) s.mode = d.newMode.toLowerCase();
  if (e.type === "session.mode_notice_delivered" && text(d.mode)) s.mode = d.mode.toLowerCase();
  if (e.type === "assistant.turn_start" && text(d.agentMode)) s.mode = d.agentMode.toLowerCase();
  if (e.type === "user.message") {
    if (text(d.agentMode)) s.mode = d.agentMode.toLowerCase();
    if (d.isAutopilotContinuation === true) s.mode = "autopilot";
    if (isScheduledWake(d)) {
      const msgId = text(d.messageId) ? d.messageId : text(e.id) ? e.id : null;
      if (!msgId || !s.activeWake || s.activeWake.msgId !== msgId) {
        if (s.activeWake) s.consecutiveNoOpWakes = s.activeWake.acted ? 0 : s.consecutiveNoOpWakes + 1;
        s.wakeSeq += 1;
        s.activeWake = { msgId, seq: s.wakeSeq, acted: false };
      }
    } else if (d.isAutopilotContinuation !== true) {
      if (!d.source && text(d.content)) {
        if (UNATTENDED_INTENT.test(d.content)) s.unattendedIntent = true;
        if (NO_SCHEDULE.test(d.content)) s.noSchedule = true;
        else if (ALLOW_SCHEDULE.test(d.content)) s.noSchedule = false;
        s.activeWake = null;
        s.consecutiveNoOpWakes = 0;
      } else if (text(d.source) && s.activeWake) {
        s.consecutiveNoOpWakes = s.activeWake.acted ? 0 : s.consecutiveNoOpWakes + 1;
        s.activeWake = null;
      }
    }
  }
  if (e.type === "subagent.completed" || e.type === "subagent.failed") {
    for (const entry of s.subagents.values()) if (entry.callId === d.toolCallId) entry.done = true;
  }
  if (e.type === "tool.execution_start" && text(d.toolCallId) && text(d.toolName)) {
    const seq = d.toolName === "save_session_automation" || d.toolName === "get_session_automation" ? nextWakeSeq(s.wake) : 0;
    s.calls.set(d.toolCallId, { name: d.toolName, args: plain(d.arguments) ? d.arguments : {}, seq });
  }
  if (e.type === "tool.execution_complete" && text(d.toolCallId)) {
    const call = s.calls.get(d.toolCallId);
    s.calls.delete(d.toolCallId);
    if (!call) return;
    const failed = d.success === false || d.result?.isError === true;
    const wasSafetyNet = s.episodeSafetyNetId !== null;
    applyToolComplete(s, { toolCallId: d.toolCallId, name: call.name, args: call.args, seq: call.seq, failed, content: d.result?.content, eventTime });
    if (wasSafetyNet && s.episodeSafetyNetId === null && call.name === "save_session_automation" && call.args.clear === true && !failed) {
      s.episodeCleared = true;
      advanceEpisode(s);
    }
  }
  if (e.type === "hook.end" && d.hookType === "postToolUse" && text(d.output?.additionalContext) && d.output.additionalContext.includes(TAG) && d.output.additionalContext.includes("parallel lanes")) {
    s.promptedEpisode = true;
  }
}

async function checkSafetyNet(payload, { env = process.env, homeDir = os.homedir(), now = Date.now } = {}) {
  if (!plain(payload)) return {};
  if (env.DESK_FACTORY_HEADLESS && env.DESK_FACTORY_HEADLESS !== "0") return {};
  if (payload.agentId || payload.agentType || payload.parentAgentId) return {};
  if (!text(payload.sessionId) || !UUID.test(payload.sessionId) || !text(payload.cwd) || !path.isAbsolute(payload.cwd)) return {};
  if (!text(payload.toolName) || !WATCHED_TOOLS.has(payload.toolName)) return {};
  const toolArgs = parseJson(payload.toolArgs) ?? {};
  const toolResult = plain(payload.toolResult) ? payload.toolResult : {};
  const failed = toolResult.resultType !== undefined && toolResult.resultType !== "success";
  // A retiring creator's history can already exceed the safety-net replay limit.
  if (!failed && payload.toolName === "get_session") {
    const id = toolArgs.project_session_id;
    const handoff = sessionSetup(id, env, "kickoff");
    if (handoff) {
      const expected = expectedSetup(handoff, env);
      if (!expected) return { additionalContext: "Hold the handoff. Verify the predecessor's root usage on its host." };
      const problem = firstReplyProblem(id, expected, env);
      return { additionalContext: problem ?? `Verified the successor's first reply on ${expected.model}, ${expected.reasoning_effort} effort, ${expected.context_tier} context.` };
    }
  }
  const home = env.COPILOT_HOME || path.join(env.HOME || homeDir, ".copilot");
  const log = path.join(home, "session-state", payload.sessionId, "events.jsonl");
  const until = Number.isSafeInteger(payload.timestamp) ? payload.timestamp : now();
  const s = {
    envelope: false,
    capability: "unknown",
    mode: "interactive",
    unattendedIntent: false,
    noSchedule: false,
    calls: new Map(),
    wake: createWakeTracker(payload.sessionId),
    subagents: new Map(),
    children: new Map(),
    episode: 1,
    episodeSafetyNetId: null,
    episodeCleared: false,
    promptedEpisode: false,
    wakeSeq: 0,
    activeWake: null,
    consecutiveNoOpWakes: 0,
  };
  let bytes = 0;
  try {
    const stat = await fs.promises.lstat(log);
    if (!stat.isFile() || stat.size > MAX_BYTES) return {};
    const actual = await fs.promises.realpath(log);
    if (!actual.startsWith(await fs.promises.realpath(home) + path.sep)) return {};
    const stream = fs.createReadStream(log);
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        bytes += Buffer.byteLength(line) + 1;
        if (bytes > MAX_BYTES || Buffer.byteLength(line) > MAX_LINE) return {};
        if (!line.trim()) continue;
        let e; try { e = JSON.parse(line); } catch { return {}; }
        const time = Date.parse(e.timestamp);
        if (!Number.isFinite(time) || time > until) continue;
        foldEvent(s, e, payload.sessionId, payload.cwd, time);
      }
    } finally { lines.close(); stream.destroy(); }
  } catch { return {}; }
  if (!s.envelope) return {};
  // Fold the current postToolUse event if it is not yet reflected in the transcript.
  const currentContent = toolResult.textResultForLlm ?? toolResult.content;
  const currentSeq = payload.toolName === "save_session_automation" || payload.toolName === "get_session_automation" ? nextWakeSeq(s.wake) : 0;
  applyToolComplete(s, { toolCallId: text(payload.toolCallId) ? payload.toolCallId : `hook-${until}`, name: payload.toolName, args: toolArgs, seq: currentSeq, failed, content: currentContent, eventTime: until });
  if (s.capability === "unavailable") return {};

  // Guard A (watchdog cadence) and Guard B (watchdog prompt phrasing) on save_session_automation.
  if (payload.toolName === "save_session_automation" && !failed && toolArgs.clear !== true) {
    const minutes = shortWatchdogMinutes(toolArgs);
    const shortCadence = minutes !== null;
    const watchdogPrompt = hasWatchdogPrompt(toolArgs.prompt, shortCadence);
    if (shortCadence || watchdogPrompt) {
      if (text(payload.toolCallId) && !claimOnce(env, payload.sessionId, `watchdog-${safeKey(payload.toolCallId)}`)) return {};
      const whyItHurts = "Why that hurts: background subagents and child sessions already deliver automatic completion notifications, so clock-paced polling burns turns printing heartbeats and stalls unblocked work behind timer ticks.";
      const insteadAndWhy = "What to do instead and why: keep pulling ready work right now (desk_ready or the repo's pull queue) so capacity stays full; use an attached bash(mode=\"async\") waiter for bounded CI/post-merge waits (wakes immediately on completion with zero wasted turns) or a deterministic zero-token `when` gate for pure checks (plugins/desk/docs/schedules.md); and keep a 45–60 min living safety net strictly for crash/drop recovery that acts or refills capacity immediately on wake, stays quiet when live lanes already own every open bar, and gets its prompt updated as work lands.";
      if (shortCadence && watchdogPrompt) {
        return {
          additionalContext: `${TAG} This ${minutes}-min automation is set up as a polling watchdog rather than a crash/drop safety net. ${whyItHurts} ${insteadAndWhy}`,
        };
      }
      if (shortCadence) {
        return {
          additionalContext: `${TAG} A ${minutes}-min recurring automation acts as a polling watchdog rather than a safety net. ${whyItHurts} ${insteadAndWhy}`,
        };
      }
      return {
        additionalContext: `${TAG} This automation prompt is phrased like a status-checking watchdog rather than a crash/drop safety net. ${whyItHurts} ${insteadAndWhy}`,
      };
    }
  }

  const at = now();
  const totalLanes = s.subagents.size + s.children.size;
  const openLanes = [...s.subagents.values()].filter(x => !x.done).length + [...s.children.values()].filter(x => !x.done).length;
  const liveWake = activeSessionWake(s.wake, at);

  if (openLanes >= LANE_THRESHOLD && (s.mode === "autopilot" || s.unattendedIntent) && !s.noSchedule && liveWake === null && !s.promptedEpisode) {
    if (!claimOnce(env, payload.sessionId, `attach-ep${s.episode}`)) return {};
    const reason = s.mode === "autopilot" ? "autopilot mode" : "an unattended run";
    return {
      additionalContext: `${TAG} You are coordinating ${openLanes} parallel lanes in ${reason} with no active session safety-net automation. Why add one: background subagents and child sessions already deliver automatic completion notifications, so a 45–60 min living safety net is strictly a crash/drop backstop outside the control loop (not a short polling watchdog). Call save_session_automation once at 45–60 min naming the concrete recovery or capacity-refill action to take on wake, update its prompt as work lands, and clear it with save_session_automation({ clear: true }) once all lanes finish.`,
    };
  }

  if (totalLanes >= LANE_THRESHOLD && openLanes === 0 && liveWake !== null && s.episodeSafetyNetId === liveWake.id) {
    if (!claimOnce(env, payload.sessionId, `cleanup-${liveWake.id}`)) return {};
    return {
      additionalContext: `${TAG} All ${totalLanes} coordinated lanes have finished while safety-net automation ${liveWake.id} is still active. Once no ready work remains, clear it with save_session_automation({ clear: true }).`,
    };
  }

  // Guard C: consecutive read-only / no-op scheduled wakes signal the safety net devolved into a watchdog.
  if (READ_ONLY_WATCHED_TOOLS.has(payload.toolName) && !failed && s.activeWake && !s.activeWake.acted) {
    const noOpStreak = s.consecutiveNoOpWakes + 1;
    if (noOpStreak >= NOOP_WAKE_THRESHOLD) {
      if (!claimOnce(env, payload.sessionId, `noop-wake-${s.activeWake.seq}`)) return {};
      return {
        additionalContext: `${TAG} ${noOpStreak} consecutive scheduled wakes ran read-only with no mutating or launching action, which means this safety net is behaving like a peek-log-sleep watchdog. Why that hurts: background subagents and child sessions already deliver automatic completion notifications, so clock-paced status peeks burn turns on empty heartbeats while unblocked work waits behind timer ticks. What to do instead and why: pull and launch or fix ready work right now on this wake (desk_ready or the repo's pull queue); move bounded CI/post-merge waits onto an attached bash(mode="async") waiter (wakes immediately on completion with zero wasted turns) or pure checks behind a deterministic zero-token \`when\` gate (plugins/desk/docs/schedules.md); and keep a 45–60 min living safety net strictly for crash/drop recovery (updating its prompt as work lands, staying quiet while live lanes own every open bar, or clearing it with save_session_automation({ clear: true }) once no work remains).`,
      };
    }
  }

  return {};
}

function main(stdin = process.stdin, stdout = process.stdout) {
  let input = "";
  let bytes = 0;
  let oversized = false;
  stdin.setEncoding("utf8");
  stdin.on("data", chunk => {
    if (oversized) return;
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_STDIN) { oversized = true; input = ""; return; }
    input += chunk;
  });
  stdin.on("end", async () => {
    let payload = null;
    if (!oversized) {
      try { payload = JSON.parse(input); } catch { /* fail-open on unreadable payload */ }
    }
    const output = await checkSafetyNet(payload).catch(() => ({}));
    stdout.write(`${JSON.stringify(output)}\n`);
  });
}

module.exports = { checkSafetyNet, main };
