"use strict";

// Copilot postToolUse safety-net check (#2375): when an unattended or autopilot coordinator spawns >=2 parallel lanes
// (background `task` subagents and/or coordinated app children) without an active session safety-net automation, prompts
// attachment once (atomically deduplicated across concurrent hook processes), reconciles attachment and clears, and
// emits one terminal-cleanup reminder only when every tracked lane has positive terminal evidence.
// Host-capability-aware, fail-open, read-only toward host APIs (never schedules or blocks from a hook).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { UUID, createWakeTracker, nextWakeSeq, recordWakeTool, activeSessionWake } = require("./wake-state.cjs");

const TAG = "[DESK_SAFETY_NET]";
const MAX_STDIN = 262144;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_LINE = 2 * 1024 * 1024;
const LANE_THRESHOLD = 2;
const CHILD_TOOLS = new Set(["create_session", "open_issue_session", "open_pr_session"]);
const WATCHED_TOOLS = new Set(["task", "create_session", "open_issue_session", "open_pr_session", "read_agent", "get_session", "get_sessions_status", "save_session_automation", "get_session_automation"]);
const UNATTENDED_INTENT = /\b(?:overnight|logging off|stepping away|go to sleep|going to bed|unattended|while i(?:'m| am) away|autonomous(?:ly)?)\b/iu;
const NO_SCHEDULE = /\b(?:no safety[- ]?net|don['’]?t schedule|do not schedule|no schedule|no (?:session )?automation|stop scheduling|without a safety[- ]?net|skip(?:ping)? (?:the )?safety[- ]?net|don['’]?t attach a safety[- ]?net|stop coordinating|stop all lanes)\b/iu;
const ALLOW_SCHEDULE = /\b(?:attach|set|add|enable|use|turn on)\s+(?:a\s+|the\s+)?(?:safety[- ]?net|session automation|schedule)\b/iu;
const TERMINAL_AGENT = new Set(["completed", "failed", "cancelled", "canceled"]);
const TERMINAL_CHILD = new Set(["idle", "completed", "done", "archived", "failed", "cancelled", "canceled"]);

const text = value => typeof value === "string";
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);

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
  if (e.type === "session.start" || e.type === "session.resume") s.envelope = d.sessionId === sessionId && d.context?.cwd === cwd;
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
    if (!d.source && !d.isAutopilotContinuation && text(d.content)) {
      if (UNATTENDED_INTENT.test(d.content)) s.unattendedIntent = true;
      if (NO_SCHEDULE.test(d.content)) s.noSchedule = true;
      else if (ALLOW_SCHEDULE.test(d.content)) s.noSchedule = false;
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
  if (e.type === "hook.end" && d.hookType === "postToolUse" && text(d.output?.additionalContext) && d.output.additionalContext.includes(TAG)) {
    s.promptedEpisode = true;
  }
}

async function checkSafetyNet(payload, { env = process.env, homeDir = os.homedir(), now = Date.now } = {}) {
  if (!plain(payload)) return {};
  if (env.DESK_FACTORY_HEADLESS && env.DESK_FACTORY_HEADLESS !== "0") return {};
  if (payload.agentId || payload.agentType || payload.parentAgentId) return {};
  if (!text(payload.sessionId) || !UUID.test(payload.sessionId) || !text(payload.cwd) || !path.isAbsolute(payload.cwd)) return {};
  if (!text(payload.toolName) || !WATCHED_TOOLS.has(payload.toolName)) return {};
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
  const toolArgs = parseJson(payload.toolArgs) ?? {};
  const toolResult = plain(payload.toolResult) ? payload.toolResult : {};
  const failed = toolResult.resultType !== undefined && toolResult.resultType !== "success";
  const currentContent = toolResult.textResultForLlm ?? toolResult.content;
  const currentSeq = payload.toolName === "save_session_automation" || payload.toolName === "get_session_automation" ? nextWakeSeq(s.wake) : 0;
  applyToolComplete(s, { toolCallId: text(payload.toolCallId) ? payload.toolCallId : `hook-${until}`, name: payload.toolName, args: toolArgs, seq: currentSeq, failed, content: currentContent, eventTime: until });
  if (s.capability === "unavailable") return {};

  const at = now();
  const totalLanes = s.subagents.size + s.children.size;
  const openLanes = [...s.subagents.values()].filter(x => !x.done).length + [...s.children.values()].filter(x => !x.done).length;
  const liveWake = activeSessionWake(s.wake, at);

  if (openLanes >= LANE_THRESHOLD && (s.mode === "autopilot" || s.unattendedIntent) && !s.noSchedule && liveWake === null && !s.promptedEpisode) {
    if (!claimOnce(env, payload.sessionId, `attach-ep${s.episode}`)) return {};
    const reason = s.mode === "autopilot" ? "autopilot mode" : "an unattended run";
    return {
      additionalContext: `${TAG} You are coordinating ${openLanes} parallel lanes in ${reason} with no active session safety-net automation. Call save_session_automation once to attach a safety net (for catching dropped handoffs or stalled lanes, not periodic idle polling), and clear it with save_session_automation({ clear: true }) once all lanes finish.`,
    };
  }

  if (totalLanes >= LANE_THRESHOLD && openLanes === 0 && liveWake !== null && s.episodeSafetyNetId === liveWake.id) {
    if (!claimOnce(env, payload.sessionId, `cleanup-${liveWake.id}`)) return {};
    return {
      additionalContext: `${TAG} All ${totalLanes} coordinated lanes have finished while safety-net automation ${liveWake.id} is still active. Once no ready work remains, clear it with save_session_automation({ clear: true }).`,
    };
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
