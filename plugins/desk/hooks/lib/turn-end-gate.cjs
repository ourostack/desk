"use strict";

// The turn-end gate for "keep the work moving": a session whose focused card is open ends its turn by recording a
// structured `turn_end` closure through `task_focus` (keeping machine lines out of operator replies; see
// docs/keep-the-work-moving.md). Legacy `Ending:` lines are still accepted when no structured closure was recorded,
// and headless lanes (which have no MCP tools) still use `Ending:` lines in their output file.
// It blocks at most once per turn, so it can neither loop nor push an agent to invent work: "no_ready_work" is a valid ending.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { MAX_WAIT_MS, UUID, matchesCopilotSession, isScheduledWake, createWakeTracker, nextWakeSeq, recordWakeTool, activeWakesForCard, renameWakeCard } = require("./wake-state.cjs");
const {
  NOT_A_PERSON,
  BOT_SUFFIX,
  normalizePersonName,
  resolveAuthoritativePeople,
  matchVerifiedPerson,
  personSourceSummary,
  parseConditionUrl,
  observedConditionsFromShell,
  observedConditionsFromTool,
  matchObservedCondition,
} = require("./turn-end-sources.cjs");
const TAG = "[DESK_TURN_END_GATE]";
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_LINE = 2 * 1024 * 1024;
const DESK = /^(?:desk-|mcp__[^ ]*desk[^ ]*__)(task_create|task_focus|task_update|task_archive|task_signoff|track_update)$/u;
// A wake exists only if a supported registrar returned a confirmed registration (see wake-state.cjs). Any other tool that looks like one is reported as unsupported.
const WAKE_TOOL = /(?:schedule|automation|workflow|wake|watch|remind|cron)/iu;
const SHELL = new Set(["bash", "Bash"]);
const SHELL_RUNNERS = new Set(["bash", "Bash", "powershell", "PowerShell"]);
const PR_URL = /^https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+$/u;
const MENTIONS_MUTATOR = /\bgh\s+(?:pr\s+create|ouro-pr)\b|\bgit\s+commit\b/u;
const SHELL_MUTATOR = /\b(?:git\s+(?:commit|push|merge|rebase|cherry-pick|apply|am)|gh\s+(?:pr\s+(?:create|merge|edit)|issue\s+create|ouro-pr))\b/u;
const MENTIONS_GH_CONDITION = /\bgh\s+(?:pr|run|issue|ouro-pr)\b/u;
const CLOSED = new Set(["done", "cancelled", "archived", "drafting"]);
const PAUSABLE_STATUSES = new Set(["blocked", "paused"]);
const ACTIVE_STATUSES = new Set(["processing", "validating"]);
const STRUCTURED_KINDS = new Set(["done", "waiting", "blocked", "no_ready_work"]);
const MUTATING_TOOLS = new Set([
  "edit", "Edit", "MultiEdit", "create", "Write", "apply_patch", "str_replace_editor", "NotebookEdit",
  "task", "Agent", "create_session", "open_issue_session", "open_pr_session",
  "create_pull_request", "create_issue", "send_session_message", "write_agent",
  "reply_to_review_thread", "reply_and_resolve_review_thread",
  "run_workflow", "run_dynamic_workflow",
]);
// Explicit operator pause / resume directives on human turns; avoids code nouns such as "the pause button" or "the resume step".
const UNPAUSE_PHRASE = /\b(?:unpause|off\s+hold|no\s+longer\s+(?:paused|blocked|on\s+hold)|done\s+pausing|(?:don['’]?t|do\s+not|stop|no\s+need\s+to)\s+(?:pause|pausing|hold\s+off|holding\s+off))\b/iu;
const PAUSE_PHRASE = new RegExp(
  [
    "(?:^|[.!?;:,\\n]\\s*|\\b(?:please|let['’]?s|let\\s+us|we\\s+should|i\\s+want\\s+to|go\\s+ahead\\s+and)\\s+)pause(?:\\s+(?:execution|work(?:ing)?|for\\s+now|here|this(?:\\s+(?:task|card|work))?|it|on\\s+(?:this|it)|everything|all\\s+(?:work|execution)|until\\b)|\\s*[.!?;:,]|\\s*$)",
    "\\b(?:stay|keep|leave\\s+(?:this|it|the\\s+(?:task|card|work))|remain)\\s+paused\\b",
    "\\bkeep\\s+(?:execution|work|this|it)\\s+paused\\b",
    "\\bpausing\\s+(?:execution|work|this|for\\s+now)\\b",
    "\\b(?:hold\\s+off|hold\\s+execution|hold\\s+everything|hold\\s+on\\s+(?:this|it)|(?:put|keep|leave)\\s+(?:this|it|the\\s+(?:task|card|work)|execution)\\s+on\\s+hold|on\\s+hold\\s+for\\s+now)\\b",
    "\\b(?:stop\\s+(?:working|execution|for\\s+now|here)|stand\\s+down|(?:let['’]?s\\s+)?park\\s+(?:this|it|the\\s+(?:task|card|work))|freeze\\s+(?:execution|this|work))\\b",
    "\\b(?:don['’]?t|do\\s+not)\\s+(?:continue|proceed|resume|execute|keep\\s+going|work\\s+on\\s+(?:this|it|the\\s+(?:task|card))|start\\s+yet|run\\s+anything\\s+yet|take\\s+action\\s+yet|do\\s+anything\\s+yet)\\b",
    "\\bwait\\s+(?:for\\s+my\\s+(?:go[- ]?ahead|signal|word|ok(?:ay)?)|until\\s+i\\s+(?:say|tell\\s+you|resume|unblock|confirm))\\b",
  ].join("|"),
  "iu",
);
const RESUME_PHRASE = new RegExp(
  [
    "(?:^|[.!?;:,\\n—-]\\s*|\\b(?:please|ok(?:ay)?,?|now,?|let['’]?s|let\\s+us|you\\s+can|ready\\s+to|time\\s+to|go\\s+ahead\\s+and)\\s+)resume(?!\\s*[:=]|\\s+(?:field|step|button|text|line|value|param|key|logic|handler)\\b)\\b",
    "\\b(?:you(?:['’]re|\\s+are)|we(?:['’]re|\\s+are)|this\\s+is|it(?:['’]s|\\s+is)|(?:the\\s+)?(?:card|task)\\s+is)\\s+unblocked\\b",
    "(?:^|[.!?;:,\\n—-]\\s*|\\b(?:please|ok(?:ay)?,?|now,?|let['’]?s|let\\s+us|you\\s+can|ready\\s+to)\\s+)(?:continue|proceed)(?:\\s+(?:working|execution|with\\b|the\\s+(?:task|card|work)\\b|now\\b)|\\s*[.!]?\\s*$)",
    "\\b(?:go\\s+ahead(?:\\s+and\\b|\\s+with\\b|[.!?,;:]|$)|carry\\s+on|keep\\s+going|pick\\s+(?:this|it|the\\s+(?:task|card|work))\\s+(?:back\\s+)?up|start\\s+working\\s+(?:on\\s+(?:this|it|the\\s+(?:task|card))\\s+)?again|get\\s+back\\s+to\\s+(?:work|this|the\\s+(?:task|card))|ship\\s+it|green\\s+light)\\b",
    "(?:^|[.!?;:,\\n—-]\\s*)approved(?:\\s*[.!?,;:]|\\s+(?:—|-|and|please|go|let)|\\s*$)|\\bi\\s+approved\\b|^\\s*go\\s*[.!]?\\s*$",
  ].join("|"),
  "iu",
);

function classifyPauseIntent(content) {
  if (!text(content)) return null;
  if (UNPAUSE_PHRASE.test(content)) return "resume";
  if (PAUSE_PHRASE.test(content)) return "pause";
  if (RESUME_PHRASE.test(content)) return "resume";
  return null;
}
// Chores a deterministic tool can do; a person is never the step that restarts them.
const TOOLABLE = /\b(?:signs?[- ]?in|logs?[- ]?in|pastes?|clicks?|run (?:this|the following) command|set (?:the|a) (?:secret|token)|add (?:the|a) (?:secret|token))\b|authorization_?request=/iu;
const FORK_OR_PR_ACTION = /\b(?:forks?\s+(?:the|this|a)\s+(?:repo|repository)|opens?\s+(?:the|this|a)\s+(?:pr|pull request))\b/giu;
const AGENT_BEFORE_FORK_OR_PR = /\b(?:(?:I|I'll|we|we'll|the agent|the lane|lane)\s+(?:(?:can|may|will|should)\s+)?|(?:me|us|the agent|the lane)\s+to\s+)(?:(?:forks?\s+(?:the|this|a)\s+(?:repo|repository)|opens?\s+(?:the|this|a)\s+(?:pr|pull request))\s+(?:and\s+then|and|then)\s+)?$/iu;
function isToolable(resume) {
  if (TOOLABLE.test(resume)) return true;
  for (const match of resume.matchAll(FORK_OR_PR_ACTION)) {
    if (!AGENT_BEFORE_FORK_OR_PR.test(resume.slice(0, match.index))) return true;
  }
  return false;
}
const FORM = `Ending: done; shipped: <PR or run URL or commit sha this session produced>
Ending: waiting; on: <named event>; condition: <optional verified GitHub PR, Actions run/job, or issue URL>; wake: <automation id that save_session_automation returned>; expires: <ISO time within 7 days>; blocks: <what cannot move>
Ending: blocked; on: <verified person from this desk or host>; resume: <exact step that restarts the work>
Ending: no ready work; checked: <where you looked for ready work>`;
const TURN_END_FORM = `task_focus({ turn_end: { kind: "done", shipped: "<PR or run URL or commit sha this session produced>" } })
task_focus({ turn_end: { kind: "waiting", on: "<named event>", condition: "<optional verified GitHub PR, Actions run/job, or issue URL>", wake: "<automation id from save_session_automation or get_session_automation>", expires: "<ISO time within 7 days>", blocks: "<what cannot move>" } })
task_focus({ turn_end: { kind: "blocked", on: "<verified person from this desk or host>", resume: "<exact step that restarts the work>" } })
task_focus({ turn_end: { kind: "no_ready_work", checked: "<where you looked for ready work>" } })`;
const text = value => typeof value === "string";
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const failure = diagnostic => ({ status: "unavailable", diagnostic });

function fields(rest) {
  const out = {};
  for (const part of rest.split(";")) {
    const at = part.indexOf(":");
    if (at > 0) out[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).trim();
  }
  return out;
}

// The reply's last `Ending:` line, within its final lines, as { kind, fields }, or null.
function endingOf(reply) {
  if (!text(reply)) return null;
  const lines = reply.split(/\r?\n/u).map(x => x.replace(/[*_`]/gu, "").trim()).filter(Boolean).slice(-6);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^Ending:\s*(done|waiting|blocked|no ready work)\b[;:,.\s-]*(.*)$/iu.exec(lines[i]);
    if (m) return { kind: m[1].toLowerCase(), fields: fields(m[2]) };
  }
  return null;
}

function structuredEnding(raw) {
  if (!plain(raw) || !text(raw.kind) || !STRUCTURED_KINDS.has(raw.kind)) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "kind") continue;
    if (text(value) && value.trim()) out[key.toLowerCase()] = value.trim();
    else if (key.toLowerCase() === "condition" && value !== undefined) out.condition = "";
  }
  return { kind: raw.kind === "no_ready_work" ? "no ready work" : raw.kind, fields: out };
}

// Judges an ending against evidence taken from the transcript. Returns { ok: true, record } or { ok: false, why }.
function judge(ending, evidence, now, structured = false) {
  if (!ending) return { ok: false, why: structured ? "no valid `turn_end` closure was recorded via `task_focus`" : "no `Ending:` line closes the reply" };
  const ev = plain(evidence) ? evidence : {};
  const tools = Array.isArray(ev.tools) ? ev.tools : [];
  const wakes = Array.isArray(ev.wakes) ? ev.wakes : [];
  const f = ending.fields;
  if (ending.kind === "done") {
    const ref = f.shipped ?? "";
    const shaped = /^https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/(?:pull\/\d+|actions\/runs\/\d+)\b/u.test(ref) || /^[0-9a-f]{7,40}$/iu.test(ref);
    if (!shaped) return { ok: false, why: "`done` needs `shipped:` with a PR or run URL or a commit sha" };
    if (!tools.includes(ref.toLowerCase())) return { ok: false, why: `\`shipped: ${ref}\` appears in no tool result of this session, so it is not something this session produced` };
    return { ok: true, record: { kind: "done", shipped: ref, ...(f.fixes ? { fixes: f.fixes } : {}) } };
  }
  if (ending.kind === "waiting") {
    for (const key of ["on", "wake", "expires", "blocks"]) if (!f[key]) return { ok: false, why: `\`waiting\` needs \`${key}:\`` };
    const at = Date.parse(f.expires);
    if (!Number.isFinite(at) || at <= now) return { ok: false, why: "`expires:` must be an ISO time in the future" };
    if (at - now > MAX_WAIT_MS) return { ok: false, why: "`expires:` is more than 7 days out; a longer wait is a decision for a person (`blocked`)" };
    if (f.wake.length < 4 || !wakes.includes(f.wake.toLowerCase())) return { ok: false, why: `no schedule, automation or watch this session registered carries \`wake: ${f.wake}\`; register one, then cite its id` };
    let condition = { kind: "unverified", verified: false, reason: "no_condition_identity" };
    if (Object.hasOwn(f, "condition")) {
      const parsed = parseConditionUrl(f.condition);
      if (!parsed) {
        return { ok: false, why: `\`condition: ${f.condition}\` is not a supported GitHub pull request, Actions run/job, or issue URL; omit \`condition\` for an unsupported wait (which stays unverified)` };
      }
      const observed = matchObservedCondition(parsed, ev.conditions);
      if (!observed) {
        return { ok: false, why: `\`condition: ${f.condition}\` was not observed in a verified GitHub tool result for this card; inspect it with a single simple \`gh\` command first, then cite its URL` };
      }
      condition = { ...parsed, verified: true, source: observed.source };
    }
    return { ok: true, record: { kind: "waiting", on: f.on, condition, wake: f.wake, expires: new Date(at).toISOString(), blocks: f.blocks } };
  }
  if (ending.kind === "blocked") {
    const rawOn = f.on ?? "";
    const normalizedOn = normalizePersonName(rawOn);
    if (!normalizedOn || NOT_A_PERSON.test(rawOn) || NOT_A_PERSON.test(normalizedOn) || BOT_SUFFIX.test(normalizedOn)) {
      return { ok: false, why: "`blocked` needs `on:` naming a verified person from this desk or host" };
    }
    const match = matchVerifiedPerson(rawOn, ev.people);
    if (!match) {
      const sources = personSourceSummary(ev.people);
      return {
        ok: false,
        why: sources
          ? `\`blocked\` \`on: ${rawOn}\` matches no verified person from this desk or host (${sources}); name a verified person or use \`waiting\` for a system event`
          : "`blocked` cannot verify `on:` because no authoritative person source was found on this desk or host (checked crew roster `_meta/desks.md`, `gh` `hosts.yml`, and `git` `user.name`)",
      };
    }
    if (!f.resume || f.resume.length < 8) return { ok: false, why: "`blocked` needs `resume:` with the exact step that restarts the work" };
    if (isToolable(f.resume)) return { ok: false, why: "`resume:` hands the person a chore a tool can do (sign-in, token, secret, click, fork/PR, expiring auth URL, command); exhaust host credentials and local tools unread, build a deterministic tool if needed, and keep going. Block on a person only for their voice, decision, money or a credential only they hold" };
    return { ok: true, record: { kind: "blocked", on: f.on, person_source: match.source, resume: f.resume } };
  }
  if (!f.checked || f.checked.length < 8) return { ok: false, why: "`no ready work` needs `checked:` naming where you looked (the roadmap's ready list, the issue queue)" };
  return { ok: true, record: { kind: "no_ready_work", checked: f.checked } };
}

function resultText(content) {
  if (Array.isArray(content)) content = content.filter(x => x?.type === "text").map(x => x.text).join("");
  return text(content) ? content : plain(content) ? JSON.stringify(content) : "";
}
const MAX_RESULT = 65536;
function parse(value) {
  if (plain(value)) return value;
  const t = resultText(value);
  if (!t || t.length > MAX_RESULT) return null;
  try { const v = JSON.parse(t); return plain(v) ? v : null; } catch { return null; }
}

// The host flattens the server's appended startup text into the same string as the Desk result.
function deskResult(raw) {
  const value = parse(raw);
  if (value) return value;
  // Card fields can themselves quote the boot text. Only split after the outer object.
  let quoted = false, depth = 0;
  for (let i = 0; i < raw.length && i < MAX_RESULT; i++) {
    if (quoted && raw[i] === "\\") { i++; continue; }
    if (raw[i] === '"') quoted = !quoted;
    if (quoted) continue;
    if (raw[i] === "{") depth++;
    if (raw[i] !== "}" || --depth !== 0) continue;
    const tail = raw.slice(i + 1).trimStart();
    if (!/^(?:Desk boot(?:, named task only:| \(session start[,;]|:)|Desk's boot has not finished or did not leave a result\.|Push route and repos for \S+ were not checked in time;)/u.test(tail)) return null;
    return parse(raw.slice(0, i + 1));
  }
  return null;
}

function state(sessionId) {
  return { calls: new Map(), target: null, status: null, session: sessionId, produced: [], observedConditions: [], wake: createWakeTracker(sessionId), unsupported: new Set(), unrecognized: false, unrecognizedCondition: false,
    human: null, interrupted: false, corrected: false, final: null, turnEnd: null, turnEndAttempted: false, pausedCard: null, priorBlockedClosure: null, turnPause: false, turnResume: false, envelope: false };
}

function clearPause(s) {
  s.pausedCard = null;
  s.priorBlockedClosure = null;
}

function captureBlockedPause(s) {
  if (!s.target || !PAUSABLE_STATUSES.has(s.status)) return;
  const prior = s.turnEndAttempted ? s.turnEnd : endingOf(s.final);
  if (prior?.kind === "blocked") s.priorBlockedClosure = { card: s.target, ending: prior };
  else if (prior) s.priorBlockedClosure = null;
}

function onHumanTurn(s, content, human) {
  captureBlockedPause(s);
  s.human = human;
  s.interrupted = false;
  s.corrected = false;
  s.final = null;
  s.turnEnd = null;
  s.turnEndAttempted = false;
  const intent = classifyPauseIntent(content);
  s.turnPause = intent === "pause";
  s.turnResume = intent === "resume";
  if (s.turnPause && s.target) s.pausedCard = s.target;
  else if (s.turnResume) clearPause(s);
}

function onAutomatedTurn(s, human) {
  s.priorBlockedClosure = null;
  s.turnEnd = null;
  s.turnEndAttempted = false;
  s.turnPause = false;
  s.turnResume = false;
  if (text(human)) {
    s.human = human;
    s.interrupted = false;
    s.corrected = false;
    s.final = null;
  }
}

// The words of a shell command when it is ONE simple command: no operators, substitutions, redirection, escapes or newlines outside quotes.
// Anything else (a compound, a wrapper, an echo of a mutator's name) is not recognized, so it can never be proof of work.
function simpleCommand(command) {
  if (!text(command) || command.length > 4096) return null;
  const words = [];
  let word = "", open = false, quote = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === "\"" && "$`\\".includes(ch)) return null;
      else word += ch;
    } else if (ch === "'" || ch === "\"") { quote = ch; open = true; }
    else if (/\s/u.test(ch)) {
      if (ch === "\n" || ch === "\r") return null;
      if (open || word) { words.push(word); word = ""; open = false; }
    } else if (";&|<>`$()\\".includes(ch)) return null;
    else word += ch;
  }
  if (quote) return null;
  if (open || word) words.push(word);
  return words;
}

// What a recognized shell call produced, as a lowercase reference taken from its own result, or null. Only a PR URL printed last by a single
// `gh pr create` / `gh ouro-pr`, or the sha in a single `git commit`'s `[branch sha]` line. A result that says the PR already exists is not new work.
function producedBy(words, raw) {
  if (!words || words.includes("--dry-run") || words.includes("--web") || words.includes("-w")) return null;
  const lines = raw.split(/\r?\n/u).map(x => x.trim()).filter(Boolean);
  if (words[0] === "gh" && (words[1] === "pr" && words[2] === "create" || words[1] === "ouro-pr" && (words[2] === undefined || words[2].startsWith("-")))) {
    if (/already exists/iu.test(raw)) return null;
    const last = lines.filter(x => !/^ouro-pr:/u.test(x)).at(-1);
    return last && PR_URL.test(last) ? last.toLowerCase() : null;
  }
  if (words[0] === "git" && words[1] === "commit") {
    for (const line of lines) { const m = /^\[[^\s\]]+(?: \([^)]*\))? ([0-9a-f]{7,40})\]/iu.exec(line); if (m) return m[1].toLowerCase(); }
  }
  return null;
}

function migrateCard(s, fromCard, toCard) {
  s.target = toCard;
  if (s.pausedCard === fromCard) s.pausedCard = toCard;
  if (s.priorBlockedClosure?.card === fromCard) s.priorBlockedClosure.card = toCard;
  for (const item of s.produced) if (item.card === fromCard) item.card = toCard;
  for (const item of s.observedConditions) if (item.card === fromCard) item.card = toCard;
  renameWakeCard(s.wake, fromCard, toCard);
}

function toolDone(s, call, failed, content, eventTime) {
  if (!call || failed) return;
  const raw = resultText(content);
  if (SHELL.has(call.name)) {
    const words = simpleCommand(call.command);
    const ref = producedBy(words, raw);
    if (ref && call.card) s.produced.push({ ref, card: call.card });
    else if (!ref && MENTIONS_MUTATOR.test(call.command ?? "")) s.unrecognized = true;
    if (call.card === s.target && (ref || SHELL_MUTATOR.test(call.command ?? ""))) clearPause(s);
    const conds = words ? observedConditionsFromShell(words, raw) : [];
    if (conds.length && call.card) {
      for (const cond of conds) s.observedConditions.push({ ...cond, card: call.card });
    } else if (!words && MENTIONS_GH_CONDITION.test(call.command ?? "")) {
      s.unrecognizedCondition = true;
    }
  } else if (SHELL_RUNNERS.has(call.name)) {
    if (call.card === s.target && SHELL_MUTATOR.test(call.command ?? "")) clearPause(s);
  } else if (call.name === "save_session_automation" || call.name === "get_session_automation") {
    recordWakeTool(s.wake, { name: call.name, clear: call.clear, card: call.card, seq: call.seq, eventTime, value: parse(content) });
  } else if (WAKE_TOOL.test(call.name) && !call.kind && !/^(?:get|list)_/u.test(call.name)) s.unsupported.add(call.name);
  else if (!call.kind) {
    if (call.card === s.target && MUTATING_TOOLS.has(call.name)) clearPause(s);
    const conds = observedConditionsFromTool(call.name, parse(content));
    if (conds.length && call.card) {
      for (const cond of conds) s.observedConditions.push({ ...cond, card: call.card });
    }
  }
  if (!call.kind) return;
  const value = deskResult(raw);
  if (call.kind === "task_focus") {
    if (call.clear) { s.target = null; s.status = null; s.turnEnd = null; s.turnEndAttempted = false; clearPause(s); return; }
    if (value?.status !== "focused") return;
    const resultCard = text(value.track) && text(value.slug) ? `${value.track}/${value.slug}` : null;
    if (call.target) {
      if (s.target !== call.target) { s.turnEnd = null; s.turnEndAttempted = false; clearPause(s); }
      s.target = call.target;
      s.status = value.task_status ?? null;
      if (s.turnPause || (s.status === "paused" && !s.turnResume)) s.pausedCard = s.target;
      if (Object.hasOwn(value, "turn_end") && (resultCard === null || resultCard === call.target)) {
        s.turnEndAttempted = true;
        s.turnEnd = structuredEnding(value.turn_end);
      }
      return;
    }
    if (!resultCard || call.card !== resultCard || s.target !== resultCard) return;
    s.status = value.task_status ?? null;
    if (s.status === "paused" && !s.turnResume) s.pausedCard = s.target;
    if (Object.hasOwn(value, "turn_end")) {
      s.turnEndAttempted = true;
      s.turnEnd = structuredEnding(value.turn_end);
    }
    return;
  }
  if (call.kind === "track_update") {
    if (call.renameTrack && s.target && s.target.startsWith(`${call.renameTrack.from}/`)) {
      migrateCard(s, s.target, `${call.renameTrack.to}/${s.target.slice(call.renameTrack.from.length + 1)}`);
    }
    return;
  }
  if (!call.target) return;
  if (call.kind === "task_create" && call.focus && value?.status === "created") {
    if (s.target !== call.target) { s.turnEnd = null; s.turnEndAttempted = false; clearPause(s); }
    s.target = call.target; s.status = call.status ?? "drafting";
    if (s.turnPause || (s.status === "paused" && !s.turnResume)) s.pausedCard = s.target;
    return;
  }
  if (call.target !== s.target) return;
  if (call.kind === "task_archive") { s.status = "archived"; return; }
  if (call.kind === "task_signoff") { s.status = value?.signoff?.state === "refused" ? "processing" : "done"; clearPause(s); return; }
  if (call.kind === "task_update") {
    if (call.moveTo) { migrateCard(s, call.target, call.moveTo); return; }
    if (call.status) {
      s.status = call.status;
      if (call.status === "paused") s.pausedCard = s.target;
      else if (ACTIVE_STATUSES.has(call.status)) clearPause(s);
    }
  }
}

function callOf(name, args) {
  if (!text(name)) return null;
  const match = DESK.exec(name);
  const target = plain(args) && text(args.track) && text(args.slug) ? `${args.track}/${args.slug}` : null;
  const raw = plain(args) ? JSON.stringify(args) : "";
  if (!match) return { kind: null, name, args: raw, command: plain(args) && text(args.command) ? args.command : null, clear: plain(args) && args.clear === true };
  if (match[1] === "task_focus" && plain(args) && args.clear === true) return { kind: "task_focus", clear: true, name, args: raw };
  const moveTo = match[1] === "task_update" && target && plain(args) && (text(args.to_track) || text(args.to_slug) || text(args.into_task))
    ? `${text(args.to_track) ? args.to_track : args.track}/${text(args.into_task) ? args.into_task : text(args.to_slug) ? args.to_slug : args.slug}` : null;
  const renameTrack = match[1] === "track_update" && plain(args) && text(args.slug) && text(args.rename_to) ? { from: args.slug, to: args.rename_to } : null;
  return { kind: match[1], target, name, args: raw, status: args?.status ?? args?.frontmatter?.status, focus: args?.focus === true, moveTo, renameTrack };
}

// A call belongs to the card focused when it was invoked, so a result that lands after focus moved is never credited to the new card.
function started(s, call) {
  if (!call) return null;
  const seq = call.name === "save_session_automation" || call.name === "get_session_automation" ? nextWakeSeq(s.wake) : 0;
  return { ...call, card: s.target, seq };
}

function copilot(s, e, payload, eventTime) {
  const d = e.data ?? {};
  if (e.agentId || d.agentId || d.parentToolCallId) return;
  if (e.type === "session.start" || e.type === "session.resume") s.envelope = matchesCopilotSession(e, s.envelope, payload.sessionId, payload.cwd);
  if (e.type === "user.message") {
    const handoff = (text(d.source) && /^agent-/iu.test(d.source)) || isScheduledWake(d);
    if (!handoff && text(d.content) && d.content.includes(TAG)) {
      s.corrected = true;
      if (text(d.interactionId)) s.human = d.interactionId;
    } else if (d.isAutopilotContinuation === true) {
      onAutomatedTurn(s, d.interactionId);
    } else if (handoff && text(d.content) && text(d.interactionId)) {
      onAutomatedTurn(s, d.interactionId);
    } else if (!d.source && text(d.content) && text(d.interactionId)) {
      onHumanTurn(s, d.content, d.interactionId);
    }
  }
  if (e.type === "abort" || e.type === "session.error" || e.type === "session.shutdown") s.interrupted = true;
  if (e.type === "tool.execution_start") s.calls.set(d.toolCallId, started(s, callOf(d.toolName, d.arguments)));
  if (e.type === "tool.execution_complete") {
    const call = s.calls.get(d.toolCallId); s.calls.delete(d.toolCallId);
    toolDone(s, call, d.success === false || d.result?.isError === true, d.result?.content, eventTime);
  }
  if (e.type === "assistant.message" && d.interactionId === s.human && !d.toolRequests?.length && text(d.content) && d.content.trim()) s.final = d.content;
  // task_complete ends the interaction without a final assistant.message.
  if (e.type === "session.task_complete" && d.success === true && s.human && (d.interactionId === undefined || d.interactionId === s.human)) {
    s.final = text(d.summary) ? d.summary : "";
  }
  if (e.type === "hook.end" && d.hookType === "agentStop" && d.output?.decision === "block" && text(d.output.reason) && d.output.reason.includes(TAG)) s.corrected = true;
}

function claude(s, e, payload, eventTime) {
  if (e.isSidechain || e.agentId) return;
  if (e.sessionId && e.sessionId !== payload.session_id) return;
  if (e.cwd === payload.cwd && e.sessionId === payload.session_id) s.envelope = true;
  const blocks = e.message?.content;
  const content = text(blocks) ? blocks : Array.isArray(blocks) ? blocks.filter(x => x?.type === "text" && text(x.text)).map(x => x.text).join("\n") : "";
  if (e.type === "user") {
    if (content.includes(TAG) && (e.isMeta || e.promptSource === "system" || e.origin?.kind === "system")) s.corrected = true;
    else if (!e.isMeta && !e.isCompactSummary && !["system", "sdk"].includes(e.promptSource) && e.origin?.kind === "human"
      && (text(blocks) || Array.isArray(blocks) && blocks.some(x => ["text", "image"].includes(x?.type)))) {
      onHumanTurn(s, content, "human");
    }
    if (content.startsWith("[Request interrupted by user")) s.interrupted = true;
  }
  if (e.toolUseResult?.interrupted || e.message?.stop_reason === "refusal") s.interrupted = true;
  if (e.type === "assistant" && Array.isArray(blocks)) {
    for (const b of blocks) if (b.type === "tool_use") s.calls.set(b.id, started(s, callOf(b.name, b.input)));
    if (["end_turn", "stop_sequence"].includes(e.message?.stop_reason)) {
      const replyText = blocks.filter(x => x?.type === "text" && text(x.text)).map(x => x.text).join("\n");
      if (replyText.trim()) s.final = replyText;
    }
  }
  if (e.type === "user" && Array.isArray(blocks)) for (const b of blocks) {
    if (b.type === "text" && text(b.text) && b.text.includes(TAG)) s.corrected = true;
    if (b.type !== "tool_result") continue;
    const call = s.calls.get(b.tool_use_id); s.calls.delete(b.tool_use_id);
    toolDone(s, call, b.is_error === true, b.content, eventTime);
  }
}

const SESSION_ID = /^(?!\.+$)[\w.-]{1,128}$/u;

function ledgerDir(env) {
  const home = env.HOME || os.homedir();
  const base = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(home, ".local", "state");
  return path.join(base, "ouroboros-skills", "desk", "turn-ends");
}

function inspectLedgerNode(target, expectedKind, { platform, uid }) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch (err) {
    if (err && err.code === "ENOENT") return { exists: false };
    return { ok: false, code: "ledger_unwritable", reason: `${target} cannot be inspected (${err?.code || err?.message || "error"})` };
  }
  if (st.isSymbolicLink()) return { ok: false, code: "ledger_untrusted", reason: `${target} is a symbolic link` };
  if (expectedKind === "dir" && !st.isDirectory()) return { ok: false, code: "ledger_unwritable", reason: `${target} is not a folder` };
  if (expectedKind === "file" && !st.isFile()) return { ok: false, code: "ledger_untrusted", reason: `${target} is not a regular file` };
  if (platform !== "win32") {
    const expectedUid = uid ?? process.getuid();
    if (st.uid !== expectedUid) return { ok: false, code: "ledger_untrusted", reason: `${target} is owned by uid ${st.uid}, not ${expectedUid}` };
    if ((st.mode & 0o022) !== 0) return { ok: false, code: "ledger_untrusted", reason: `${target} is writable by group or others (mode ${(st.mode & 0o777).toString(8)})` };
  }
  return { ok: true, exists: true, stat: st };
}

// The ending is recorded for the runner outside the agent (a wait's expiry, "no ready work" audits). Recording never blocks the turn.
// Returns `{ ok: true }` or `{ ok: false, code, reason }`: the gate reports an untrusted or unwritable ledger as an unverified diagnostic, and never blocks on it.
function record(env, entry, { platform = process.platform, uid } = {}) {
  if (!text(entry?.session) || !SESSION_ID.test(entry.session)) {
    return { ok: false, code: "ledger_untrusted", reason: `session id ${JSON.stringify(entry?.session)} is not a valid ledger filename` };
  }
  const dir = ledgerDir(env);
  const trust = { platform, uid };
  let dirCheck = inspectLedgerNode(dir, "dir", trust);
  if (dirCheck.ok === false) return dirCheck;
  if (!dirCheck.exists) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      return { ok: false, code: "ledger_unwritable", reason: `${dir} could not be created (${err?.code || err?.message || "error"})` };
    }
    dirCheck = inspectLedgerNode(dir, "dir", trust);
    if (dirCheck.ok === false) return dirCheck;
    if (!dirCheck.exists) return { ok: false, code: "ledger_unwritable", reason: `${dir} disappeared after creation` };
  }
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch (err) {
    return { ok: false, code: "ledger_unwritable", reason: `${dir} is not writable (${err?.code || err?.message || "error"})` };
  }
  const file = path.join(dir, `${entry.session}.jsonl`);
  const fileCheck = inspectLedgerNode(file, "file", trust);
  if (fileCheck.ok === false) return fileCheck;
  if (fileCheck.exists) {
    try {
      fs.accessSync(file, fs.constants.W_OK);
    } catch (err) {
      return { ok: false, code: "ledger_unwritable", reason: `${file} is not writable (${err?.code || err?.message || "error"})` };
    }
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  let fd;
  try {
    fd = fs.openSync(file, flags, 0o600);
  } catch (err) {
    const code = err && (err.code === "ELOOP" || err.code === "ENXIO") ? "ledger_untrusted" : "ledger_unwritable";
    return { ok: false, code, reason: `${file} could not be opened (${err?.code || err?.message || "error"})` };
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { ok: false, code: "ledger_untrusted", reason: `${file} is not a regular file` };
    if (platform !== "win32") {
      const expectedUid = uid ?? process.getuid();
      if (fst.uid !== expectedUid) return { ok: false, code: "ledger_untrusted", reason: `${file} is owned by uid ${fst.uid}, not ${expectedUid}` };
      if ((fst.mode & 0o022) !== 0) return { ok: false, code: "ledger_untrusted", reason: `${file} is writable by group or others (mode ${(fst.mode & 0o777).toString(8)})` };
    }
    fs.writeSync(fd, `${JSON.stringify(entry)}\n`);
    return { ok: true };
  } catch (err) {
    return { ok: false, code: "ledger_unwritable", reason: `${file} could not be written (${err?.code || err?.message || "error"})` };
  } finally {
    fs.closeSync(fd);
  }
}

async function checkTurnEnd({ host, payload, env = process.env, now = Date.now }) {
  if (!plain(payload) || !["copilot", "claude"].includes(host)) return { status: "excluded" };
  if (env.DESK_FACTORY_HEADLESS && env.DESK_FACTORY_HEADLESS !== "0") return { status: "excluded" };
  if (payload.agentId || payload.agent_id || payload.agent_transcript_path || payload.parent_thread_id || payload.error) return { status: "excluded" };
  if (host === "copilot" ? payload.stopReason !== "end_turn" || payload.reason : payload.hook_event_name !== "Stop" || (payload.stop_reason && payload.stop_reason !== "end_turn")) return { status: "excluded" };
  const id = host === "copilot" ? payload.sessionId : payload.session_id;
  const log = host === "copilot" ? payload.transcriptPath : payload.transcript_path;
  if (!UUID.test(id ?? "") || !text(log) || !path.isAbsolute(log) || !text(payload.cwd) || !path.isAbsolute(payload.cwd)) return failure("invalid_identity");
  const home = host === "copilot" ? env.COPILOT_HOME || path.join(env.HOME || "", ".copilot") : path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || "", ".claude"), "projects");
  const expected = host === "copilot" ? path.join(home, "session-state", id, "events.jsonl") : null;
  if (expected ? path.resolve(log) !== path.resolve(expected) : !path.resolve(log).startsWith(path.resolve(home) + path.sep) || path.basename(log) !== `${id}.jsonl`) return failure("foreign_transcript");
  const until = host === "copilot" ? payload.timestamp : Date.now();
  if (!Number.isSafeInteger(until) || until < 0) return failure("invalid_timestamp");
  const s = state(id);
  let bytes = 0;
  try {
    const stat = await fs.promises.lstat(log);
    if (!stat.isFile() || stat.size > MAX_BYTES) return failure("transcript_limit");
    const actual = await fs.promises.realpath(log);
    if (!actual.startsWith(await fs.promises.realpath(home) + path.sep)) return failure("foreign_transcript");
    const stream = fs.createReadStream(log);
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        bytes += Buffer.byteLength(line) + 1;
        if (bytes > MAX_BYTES || Buffer.byteLength(line) > MAX_LINE) return failure("transcript_limit");
        if (!line.trim()) continue;
        let e; try { e = JSON.parse(line); } catch { return failure("transcript_unreadable"); }
        const time = Date.parse(e.timestamp);
        if (!Number.isFinite(time)) return failure("transcript_timestamp");
        if (time > until) continue;
        if (host === "copilot") copilot(s, e, payload, time); else claude(s, e, payload, time);
      }
    } finally { lines.close(); stream.destroy(); }
  } catch { return failure("transcript_unreadable"); }
  if (!s.envelope) return failure("foreign_session");
  if (!s.human || s.interrupted || !s.target || CLOSED.has(s.status)) return { status: "no_open_job" };
  const final = host === "claude" ? payload.last_assistant_message : s.final;
  if (!text(final)) return failure("final_reply_unavailable");
  const at = now();
  const ending = s.turnEndAttempted ? s.turnEnd : endingOf(final);
  let resolvedPeople = null;
  const people = () => (resolvedPeople ??= resolveAuthoritativePeople({ cwd: payload.cwd, env }));
  // Only what was produced, observed, or registered under the card now focused counts: another card's output, or output before any focus, is not this job's proof.
  const evidence = {
    tools: s.produced.filter(x => x.card === s.target).map(x => x.ref),
    wakes: activeWakesForCard(s.wake, s.target, at),
    conditions: s.observedConditions.filter(x => x.card === s.target),
    people: ending?.kind === "blocked" ? people() : [],
  };
  const verdict = judge(ending, evidence, at, true);
  if (!verdict.ok && ending?.kind === "waiting" && s.unsupported.size) verdict.why += `; ${[...s.unsupported].join(", ")} registered something this gate cannot confirm (only save_session_automation is supported), so it counts as unverified`;
  if (!verdict.ok && ending?.kind === "waiting" && s.unrecognizedCondition && Object.hasOwn(ending.fields, "condition")) verdict.why += "; a shell command here mentioned gh pr, gh run, gh issue or gh ouro-pr but was not a single simple command (no &&, ;, pipes, substitutions, redirection or wrappers), so its output counts as unverified";
  if (!verdict.ok && ending?.kind === "done" && s.unrecognized) verdict.why += "; a shell command here mentioned gh pr create, gh ouro-pr or git commit but was not a single simple command (no &&, ;, pipes, substitutions, redirection or wrappers), so its output counts as unverified";
  const entry = { session: id, host, at: new Date(at).toISOString(), card: s.target, card_status: s.status };
  if (verdict.ok) {
    const res = record(env, { ...entry, ending: verdict.record });
    return res.ok ? { status: "complete" } : failure(res.code);
  }
  const paused = s.pausedCard === s.target
    || (s.priorBlockedClosure !== null
      && s.priorBlockedClosure.card === s.target
      && PAUSABLE_STATUSES.has(s.status)
      && judge(s.priorBlockedClosure.ending, { ...evidence, people: people() }, at, true).ok);
  if (paused) return { status: "paused" };
  if (payload.stop_hook_active === true || s.corrected) {
    const res = record(env, { ...entry, ending: { kind: "unverified", why: verdict.why } });
    return res.ok ? { status: "unverified", diagnostic: "turn_end_gate_exhausted" } : failure(res.code);
  }
  const next = host === "copilot"
    ? "A milestone, a peer reply or a scheduled wake does not finish the assignment. Check the whole outcome and continue any ready work now."
    : "If ready work remains, do it.";
  const finish = host === "copilot"
    ? "The person may see only your final reply or the summary you give task_complete in autopilot. Make it stand alone: briefly answer their original request, including what you found and what it means. Never report or cite Desk bookkeeping (task_focus, the closure, the card's name, path or status). End with any question or decision request that still needs their answer. Don't invent one."
    : "Send a normal reply.";
  return { status: "correction", output: { decision: "block", reason:
    `Keep working the card, or record a structured turn_end closure with task_focus before replying. ${TAG} The focused card is open: ${verdict.why}. ${next} If none remains, never add an Ending: line to your reply. Call task_focus with one of these turn_end objects filled in with facts you can show:\n${TURN_END_FORM}\n"no_ready_work" is a valid ending: record it, never invent work to avoid it. This is the only correction; do not repeat finished steps. ${finish}` } };
}

// Headless lanes (no transcript, no hooks): `check` reads the lane's output file and judges its last `Ending:` line.
// A `done` counts only if GitHub shows an open or merged PR for the lane's branch (a closed, unmerged one does not) that was created at or after the job's start (`--since`), so a reused branch name cannot be satisfied by an earlier job's PR, since the output file is the agent's own words.
// `waiting` is refused: a headless lane has no registered wake to verify. Exit 0 = acceptable and recorded, 10 = not shipped, 2 = bad call, 3 = the ledger could not be written.
function headlessCheck({ session, output, repo, head, card = head, prExists, env = process.env, cwd = null, deskRoot = null, people, now = Date.now }) {
  const at = now();
  const ending = endingOf(output);
  let verdict;
  if (ending && ending.kind === "waiting") verdict = { ok: false, why: "a headless lane cannot register a wake; end `done`, `blocked` on a person, or `no ready work`" };
  else if (ending && ending.kind === "done") {
    const pr = prExists(repo, head);
    verdict = pr ? { ok: true, record: { kind: "done", shipped: pr, ...(ending.fields.fixes ? { fixes: ending.fields.fixes } : {}) } } : { ok: false, why: `\`done\` but GitHub shows no pull request for ${head} in ${repo}; push the branch and open one` };
  } else {
    const resolvedPeople = ending?.kind === "blocked"
      ? (Array.isArray(people) ? people : resolveAuthoritativePeople({ cwd, env, deskRoot }))
      : [];
    verdict = judge(ending, { tools: [], wakes: [], conditions: [], people: resolvedPeople }, at);
  }
  const written = record(env, { session, host: "headless", at: new Date(at).toISOString(), card, ending: verdict.ok ? verdict.record : { kind: "unverified", why: verdict.why } });
  // Exit 0 promises the ending was recorded, so an accepted ending the ledger cannot hold is its own operational failure, never a quiet 0; a rejected one stays 10 and keeps the lane working.
  if (!written.ok && verdict.ok) {
    const hint = written.code === "ledger_untrusted"
      ? `Repair the ledger path so it is a real folder and regular files owned by your user with mode 700/600 and no symlinks (${written.reason})`
      : `Check that folder is writable (it must be a folder, with free space and permission: ${written.reason})`;
    return { code: 3, text: `${TAG} the ending was not recorded: the ledger folder ${ledgerDir(env)} could not be written. The work itself is unchanged; do not redo it. ${hint}, then run this check again.` };
  }
  if (verdict.ok) return { code: 0, text: "" };
  return { code: 10, text: `Keep working, or end with exactly one of these lines, filled in with facts you can show. ${TAG} ${verdict.why}.\n${FORM.split("\n").filter(l => !l.includes("waiting")).join("\n")}\n"No ready work" is a valid ending: say it, never invent work.${written.ok ? "" : ` (This check also could not record the attempt: the ledger folder ${ledgerDir(env)} is not writable — ${written.reason}.)`}` };
}

function cli(argv) {
  const [cmd, ...rest] = argv;
  const a = {};
  for (let i = 0; i < rest.length; i += 2) a[rest[i]?.replace(/^--/u, "")] = rest[i + 1];
  const BAD_CALL = "bad-call";
  const usage = "usage: node turn-end-gate.cjs check --session <id> --evidence-file <output.txt> --pr-head <branch> --card <task card, such as work/task> --since <job start, ISO 8601> --repo <owner/repo>";
  if (cmd !== "check" || !a.session || !a["evidence-file"] || !a["pr-head"] || !a.card?.trim() || !Number.isFinite(Date.parse(a.since)) || !/^[\w.-]+\/[\w.-]+$/u.test(a.repo ?? "")) { process.stderr.write(`${BAD_CALL}: ${usage}\n`); return 2; }
  let output;
  try { output = fs.readFileSync(a["evidence-file"], "utf8"); } catch (e) { process.stderr.write(`${BAD_CALL}: ${usage}\n`); return 2; }
  const since = Date.parse(a.since);
  const prExists = (repo, head) => {
    const r = require("node:child_process").spawnSync("gh", ["pr", "list", "--repo", repo, "--head", head, "--state", "all", "--json", "url,state,createdAt", "--limit", "20"], { encoding: "utf8", windowsHide: true });
    try { return JSON.parse(r.stdout).find(p => (p.state === "OPEN" || p.state === "MERGED") && Date.parse(p.createdAt) >= since)?.url ?? null; } catch { return null; }
  };
  const r = headlessCheck({ session: a.session.replace(/[^\w.-]/gu, "_"), output, repo: a.repo, head: a["pr-head"], card: a.card.trim(), prExists, cwd: process.cwd(), deskRoot: a.desk ?? null });
  if (r.text) (r.code === 3 ? process.stderr : process.stdout).write(`${r.text}\n`);
  return r.code;
}
if (require.main === module) process.exitCode = cli(process.argv.slice(2));
module.exports = { checkTurnEnd, classifyPauseIntent, endingOf, judge, headlessCheck, record };
