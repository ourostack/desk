"use strict";

// A drain Desk replaces can still be running, and Shepherd sends every message for it to the successor. Desk leaves the notice in a
// folder named after the exact old session, and that session's own hooks show it on its next command. Nothing here resumes a session.

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** How long the successor waits for a running session's checkpoint. */
const HANDOFF_MS = 10 * 60_000;
/** A live session that has written nothing for this long is idle: no single wait for a tool lasts longer. */
const QUIET_MS = 15 * 60_000;

const SAFE_ID = /^[\w-]+$/u;
const HANDS_OUT = /(?:^|[^a-z_])(?:create_session|open_issue_session|open_pr_session|task|write_agent)$/iu;
const SHELL = /(?:^|[^a-z_])(?:bash|powershell)$/iu;
const SHELL_HANDS_OUT = /\bshepherd(?:\.mjs)?["']?\s+create\b|\bouro-pr["']?\s+claim\b(?!s)(?![^;&|\n]*\s--renew\b)/iu;

const folder = (home, session) => (SAFE_ID.test(session) ? path.join(home, "replaced", session) : null);
const base = (home, session, repo) => {
  const dir = folder(home, session);
  return dir && path.join(dir, repo.toLowerCase().replace("/", "--"));
};
const checkpointFile = (home, session, repo) => `${base(home, session, repo)}.md`;

function readNotice(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Tells `session` it no longer drains `repo`. Repeating it keeps the first notice, and so its time. */
function leaveNotice(home, session, repo, now) {
  const file = base(home, session, repo);
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (readNotice(`${file}.json`)) return;
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ repo, at: new Date(now).toISOString() })}\n`, { mode: 0o600 });
  fs.renameSync(temporary, `${file}.json`);
}

/** The session is the drain again, so a later replacement starts afresh. */
function withdrawNotice(home, session, repo) {
  const file = base(home, session, repo);
  if (!file || !fs.existsSync(`${file}.json`)) return;
  for (const end of [".json", ".told", ".md"]) fs.rmSync(`${file}${end}`, { force: true });
}

function savedCheckpoint(home, session, repo) {
  if (!folder(home, session)) return null;
  const file = checkpointFile(home, session, repo);
  try {
    return fs.statSync(file).isFile() && fs.readFileSync(file, "utf8").trim() ? file : null;
  } catch {
    return null;
  }
}

function alive(pid) {
  // 0 and 1 reach far more than one process.
  if (!Number.isSafeInteger(pid) || pid < 2) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Whether a Copilot session's process is alive and it has done something lately. */
function isRunning(session, now, env = process.env) {
  if (!SAFE_ID.test(session)) return false;
  const dir = path.join(env.COPILOT_HOME || path.join(os.homedir(), ".copilot"), "session-state", session);
  try {
    return now - fs.statSync(path.join(dir, "events.jsonl")).mtimeMs < QUIET_MS &&
      fs.readdirSync(dir).some((name) => alive(Number(/^inuse\.(\d+)\.lock$/u.exec(name)?.[1])));
  } catch {
    return false;
  }
}

const wasTold = (home, session, repo) => Boolean(folder(home, session)) && fs.existsSync(`${base(home, session, repo)}.told`);

/** What to say about a replaced session that is still working without a checkpoint once its time to save one is over, else null. */
function stillWorking(home, session, repo, now, env) {
  const file = base(home, session, repo);
  const notice = file && readNotice(`${file}.json`);
  if (!notice || now - Date.parse(notice.at) < HANDOFF_MS || savedCheckpoint(home, session, repo) || !isRunning(session, now, env)) return null;
  return `the replaced session ${session} is still working and has saved no checkpoint${wasTold(home, session, repo) ? "" : ". It hasn't seen the notice that it was replaced"}, so both may hand out work`;
}

function noticeText(home, session, { repo, at }, now) {
  const until = Date.parse(at) + HANDOFF_MS;
  const file = checkpointFile(home, session, repo);
  return `Stop handing out work for ${repo}. Desk has replaced this session as its issue drain, because wakes no longer reach it. ` +
    "Start no session or helper and claim nothing there. Leave your claims, workers and reviewers as they are, because your successor takes them over. " +
    (savedCheckpoint(home, session, repo) ? `Your checkpoint is saved in ${file}. Add anything it misses, then end your turn.`
      : `Now write your checkpoint, all at once, to ${file}: open claims, reviews due and when, each worker you started and its job, pull requests you watch, and promises not yet kept. Then end your turn. ` +
        (now < until ? `Your successor starts when it is saved, or without it at ${new Date(until).toISOString()}.` : "Your successor may already be working, and Desk tells it when the checkpoint is saved."));
}

/** Creates `file` once: "first", then "seen", or "unknown" when it can't be written. */
function mark(file) {
  try {
    fs.closeSync(fs.openSync(file, "wx", 0o600));
    return "first";
  } catch (error) {
    return error?.code === "EEXIST" ? "seen" : "unknown";
  }
}

const handsOut = (tool, args) => HANDS_OUT.test(tool) || (SHELL.test(tool) && SHELL_HANDS_OUT.test(String(args?.command)));

/**
 * What a hook says before a replaced drain's tool call: `{ note, hold }`, or null for every other session. The first call of any kind,
 * and each new call that hands out work, is held once. The same call sent again runs.
 */
function replacedNote(payload, { home, now = Date.now() }) {
  try {
    const session = payload.session_id ?? payload.sessionId;
    // A helper keeps working. Only the drain itself hands over.
    if (typeof session !== "string" || payload.agent_id || payload.agentId) return null;
    const dir = folder(home, session);
    if (!dir || !fs.existsSync(dir)) return null;
    const notices = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => readNotice(path.join(dir, name))).filter(Boolean);
    if (!notices.length) return null;
    const tool = payload.tool_name ?? payload.toolName;
    let args = payload.tool_input ?? payload.toolArgs;
    if (typeof args === "string") args = JSON.parse(args);
    const told = notices.map((notice) => mark(`${base(home, session, notice.repo)}.told`));
    let shown = notices.filter((_, index) => told[index] !== "seen");
    let hold = told.includes("first");
    if (handsOut(tool, args)) {
      const call = mark(path.join(dir, `${createHash("sha256").update(JSON.stringify([tool, args])).digest("hex")}.held`));
      if (call !== "seen") shown = notices;
      hold ||= call === "first";
    }
    if (!shown.length) return null;
    return { note: shown.map((notice) => noticeText(home, session, notice, now)).join("\n\n"), hold };
  } catch {
    return null;
  }
}

const HELD = "This call did not run. If you still need it, for example to push finished work, send it again and it runs.";

module.exports = { HANDOFF_MS, QUIET_MS, HELD, leaveNotice, withdrawNotice, savedCheckpoint, isRunning, wasTold, stillWorking, replacedNote };
