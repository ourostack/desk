"use strict";

// A drain Desk replaces can still be running, and Shepherd sends every message for it to the successor. Desk leaves the notice in a
// folder named after the exact old session, and that session's own hooks show it on its next command. Nothing here resumes a session.

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** When a running session still owes its checkpoint after this long, it is told again and `poll` and `status` warn. */
const HANDOFF_MS = 10 * 60_000;
/** A live session that has written nothing for this long is idle: no single wait for a tool lasts longer. */
const QUIET_MS = 15 * 60_000;

const SAFE_ID = /^[\w-]+$/u;
const STARTS = /(?:^|[^a-z_])(?:create_session|open_issue_session|open_pr_session|task)$/iu;
const MESSAGES = /(?:^|[^a-z_])(?:send_session_message|write_agent)$/iu;
const SHELL = /(?:^|[^a-z_])(?:bash|powershell)$/iu;
const SHEPHERD = String.raw`\bshepherd(?:\.mjs)?["']?(?:\s+--?[\w-]+(?:[= ][^\s-]\S*)?)*\s+`;
const SHELL_MESSAGES = new RegExp(`${SHEPHERD}send\\b`, "iu");
const SHELL_STARTS = new RegExp(String.raw`${SHEPHERD}create\b|\bouro-pr["']?\s+claim\b(?!s)(?![^;&|\n]*\s--renew\b)`, "iu");
const ISSUE = /#\d|\/(?:issues|pull)\/\d/u;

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

const hasNotice = (home, session, repo) => Boolean(folder(home, session)) && fs.existsSync(`${base(home, session, repo)}.json`);

/** The session is the drain again, so a later replacement starts afresh. `current` is asked last, because another poll may have just replaced it. */
function withdrawNotice(home, session, repo, current) {
  if (!hasNotice(home, session, repo) || !current()) return;
  const file = base(home, session, repo);
  for (const end of [".json", ".told", ".handed", ".helped", ".md"]) fs.rmSync(`${file}${end}`, { force: true });
}

const modified = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;

/**
 * The session's checkpoint and when it was saved, or null. `current` is false once the session handed out work after saving it. `after` is
 * when it or a helper last did, if that was later: a helper it left running can't update the checkpoint, so it only gets mentioned.
 */
function savedCheckpoint(home, session, repo) {
  const file = folder(home, session) && checkpointFile(home, session, repo);
  try {
    if (!file || !fs.readFileSync(file, "utf8").trim()) return null;
    const at = modified(file);
    const handed = modified(`${base(home, session, repo)}.handed`) ?? 0;
    const last = Math.max(handed, modified(`${base(home, session, repo)}.helped`) ?? 0);
    return { file, at: new Date(at).toISOString(), current: at >= handed, ...(last > at ? { after: new Date(last).toISOString() } : {}) };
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

/** A replaced session that is still working and whose checkpoint is missing or out of date: its successor must not hand out work yet. */
const owesCheckpoint = (home, session, repo, now, env) => !savedCheckpoint(home, session, repo)?.current && isRunning(session, now, env);

/** What to say when that has lasted too long, or it handed out work after being told to stop. Else null. */
function stillWorking(home, session, repo, now, env) {
  const file = base(home, session, repo);
  const notice = file && readNotice(`${file}.json`);
  if (!notice || !owesCheckpoint(home, session, repo, now, env)) return null;
  const handed = modified(`${file}.handed`);
  if (handed) return `the replaced session ${session} handed out work at ${new Date(handed).toISOString()}, after it was told to stop, and hasn't added it to its checkpoint`;
  if (now - Date.parse(notice.at) < HANDOFF_MS) return null;
  return `the replaced session ${session} is still working and has saved no checkpoint${wasTold(home, session, repo) ? "" : ". It hasn't seen the notice that it was replaced"}`;
}

function noticeText(home, session, { repo }) {
  const file = checkpointFile(home, session, repo);
  const saved = savedCheckpoint(home, session, repo);
  return `Stop handing out work for ${repo}. Desk has replaced this session as its issue drain, because wakes no longer reach it. ` +
    "Start no session or helper and claim nothing there. Leave your claims, workers and reviewers as they are, because your successor takes them over. " +
    (saved?.current ? `Your checkpoint is saved in ${file}. Your successor works from it, so add anything it misses, then end your turn.`
      : `Now ${saved ? "bring your checkpoint up to date" : "write your checkpoint"}, all at once, in ${file}: open claims, reviews due and when, each worker you started and its job, pull requests you watch, and promises not yet kept. Then end your turn. ` +
        "Your successor hands out nothing while you are still working without it.");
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

/** Whether a call hands out work in `repo`. A message counts when it names an issue or pull request, and a call that names only other repositories doesn't. */
function handsOut(tool, args, repo) {
  const text = JSON.stringify(args ?? null);
  const command = SHELL.test(tool) ? String(args?.command) : "";
  if (!STARTS.test(tool) && !SHELL_STARTS.test(command) && !((MESSAGES.test(tool) || SHELL_MESSAGES.test(command)) && ISSUE.test(text))) return false;
  const owner = repo.split("/")[0].replaceAll(".", "\\.");
  const named = [...text.matchAll(new RegExp(String.raw`github\.com/([\w-]+/[\w.-]*\w)|--project[= ]["'\\]*([\w-]+/[\w.-]*\w)|([\w-]+/[\w.-]*\w)#\d|(?<![\w/.-])(${owner}/[\w.-]*\w)`, "giu"))]
    .map((match) => match.slice(1).find(Boolean).toLowerCase());
  return !named.length || named.includes(repo.toLowerCase());
}

/** Marks the session told: "first" also when it was told a while ago and still owes its checkpoint. */
function tell(home, session, repo, now) {
  const file = `${base(home, session, repo)}.told`;
  const told = mark(file);
  if (told !== "seen" || savedCheckpoint(home, session, repo)?.current || now - modified(file) < HANDOFF_MS) return told;
  fs.utimesSync(file, now / 1000, now / 1000);
  return "first";
}

/**
 * What a hook says before a replaced drain's tool call: `{ note, hold }`, or null for every other session. The first call of any kind,
 * and each new call that hands out work, is held once. The same call sent again runs, and handing out work makes its checkpoint out of date.
 */
function replacedNote(payload, { home, now = Date.now() }) {
  try {
    const session = payload.session_id ?? payload.sessionId;
    if (typeof session !== "string") return null;
    const dir = folder(home, session);
    if (!dir || !fs.existsSync(dir)) return null;
    const notices = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => readNotice(path.join(dir, name))).filter(Boolean);
    if (!notices.length) return null;
    const tool = payload.tool_name ?? payload.toolName;
    let args = payload.tool_input ?? payload.toolArgs;
    if (typeof args === "string") args = JSON.parse(args);
    const handing = notices.filter((notice) => handsOut(tool, args, notice.repo));
    const record = (end) => {
      for (const notice of handing) fs.writeFileSync(`${base(home, session, notice.repo)}${end}`, "", { mode: 0o600 });
    };
    // A helper keeps working, and only the drain itself is told.
    if (payload.agent_id || payload.agentId) {
      record(".helped");
      return null;
    }
    const told = notices.map((notice) => tell(home, session, notice.repo, now));
    const shown = notices.filter((notice, index) => told[index] !== "seen" || handing.includes(notice));
    let hold = told.includes("first");
    if (handing.length) {
      const call = mark(path.join(dir, `${createHash("sha256").update(JSON.stringify([tool, args])).digest("hex")}.held`));
      hold ||= call === "first";
      if (!hold) record(".handed");
    }
    if (!shown.length) return null;
    return { note: shown.map((notice) => noticeText(home, session, notice)).join("\n\n"), hold };
  } catch {
    return null;
  }
}

const HELD = "This call did not run. If you still need it, for example to push finished work, send it again and it runs.";

module.exports = { HELD, checkpointFile, hasNotice, leaveNotice, withdrawNotice, savedCheckpoint, owesCheckpoint, wasTold, stillWorking, replacedNote };
