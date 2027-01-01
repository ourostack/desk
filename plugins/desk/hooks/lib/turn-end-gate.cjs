"use strict";

// The turn-end gate for "keep the work moving": a session whose focused card is open ends its turn by recording a
// structured `turn_end` closure through `task_focus` (keeping machine lines out of operator replies; see
// docs/keep-the-work-moving.md). Legacy `Ending:` lines are still accepted when no structured closure was recorded,
// and headless lanes (which have no MCP tools) still use `Ending:` lines in their output file.
// It never holds a turn. An open card with no ending goes in the ledger, and the agent gets a note with its next prompt (turn-end-note.cjs).
// "no_ready_work" is a valid ending, so no agent has to invent work.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { classifyPauseIntent } = require("../../mcp/src/desk/pause-intent.cjs");
const { readWaitTime } = require("../../mcp/src/desk/wait-time.cjs");
const { UUID, matchesCopilotSession, isScheduledWake, createWakeTracker, nextWakeSeq, recordWakeTool, activeWakesForCard, renameWakeCard } = require("./wake-state.cjs");
const {
  NOT_A_PERSON,
  BOT_SUFFIX,
  normalizePersonName,
  resolveAuthoritativePeople,
  matchVerifiedPerson,
  personSourceSummary,
  parseConditionUrl,
  outputLines,
  prCreationResult,
  observeShellConditions,
  observedConditionsFromTool,
  matchObservedCondition,
} = require("./turn-end-sources.cjs");
const TAG = "[DESK_TURN_END_GATE]";
const MAX_LINE = 16 * 1024 * 1024;
const READ_BYTES = 256 * 1024;
const MAX_RETAINED = 4 * 1024 * 1024;
class TranscriptLimit extends Error {}
const DESK = /^(?:desk-|mcp__[^ ]*desk[^ ]*__)(task_create|task_focus|task_update|task_archive|task_signoff|track_update)$/u;
// A wake exists only if a supported registrar returned a confirmed registration (see wake-state.cjs). Any other tool that looks like one is reported as unsupported.
const WAKE_TOOL = /(?:schedule|automation|workflow|wake|watch|remind|cron)/iu;
const SHELL = new Set(["bash", "Bash"]);
const SHELL_RUNNERS = new Set(["bash", "Bash", "powershell", "PowerShell"]);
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
const text = value => typeof value === "string";
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const failure = diagnostic => ({ status: "unavailable", diagnostic });

function fields(rest) {
  const out = {};
  for (const [part] of rest.matchAll(/[^;]+/gu)) {
    const at = part.indexOf(":");
    if (at > 0) out[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).trim();
  }
  return out;
}

// The reply's last `Ending:` line, within its final lines, as { kind, fields }, or null.
function endingOf(reply) {
  if (!text(reply)) return null;
  let end = reply.length, left = 6;
  while (end > 0 && left > 0) {
    const start = reply.lastIndexOf("\n", end - 1);
    const line = reply.slice(start + 1, end).replace(/[*_`]/gu, "").trim();
    end = start;
    if (!line) continue;
    left--;
    const m = /^Ending:\s*(done|waiting|blocked|no ready work)\b[;:,.\s-]*(.*)$/iu.exec(line);
    if (m) return { kind: m[1].toLowerCase(), fields: fields(m[2]) };
  }
  return null;
}

function structuredEnding(raw) {
  if (!plain(raw) || !text(raw.kind) || !STRUCTURED_KINDS.has(raw.kind)) return null;
  if (JSON.stringify(raw).length > MAX_RESULT) throw new TranscriptLimit();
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
    if (!tools.includes(ref.toLowerCase())) return { ok: false, why: `\`shipped: ${ref}\` appears in no tool result that confirms this session produced it for this card` };
    return { ok: true, record: { kind: "done", shipped: ref, ...(f.fixes ? { fixes: f.fixes } : {}) } };
  }
  if (ending.kind === "waiting") {
    for (const key of ["on", "expires", "blocks"]) if (!f[key]) return { ok: false, why: `\`waiting\` needs \`${key}:\`` };
    const registered = (f.wake?.length ?? 0) >= 4 && wakes.includes(f.wake.toLowerCase());
    const { at, why } = readWaitTime(f.expires, now, { loose: registered });
    if (why) return { ok: false, why: `\`expires:\` ${why}` };
    if (!f.wake) return { ok: false, why: "`waiting` needs `wake:`" };
    if (!registered) return { ok: false, why: `no schedule, automation or watch this session registered carries \`wake: ${f.wake}\`; register one, then cite its id` };
    let condition = { kind: "unverified", verified: false, reason: "no_condition_identity" };
    if (hasOwn(f, "condition")) {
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
function parse(value, limit = MAX_RESULT) {
  if (plain(value)) return value;
  const t = resultText(value);
  if (!t || t.length > limit || !t.trimStart().startsWith("{")) return null;
  try { const v = JSON.parse(t); return plain(v) ? v : null; } catch { return null; }
}

// The host flattens the server's appended startup text into the same string as the Desk result.
function deskResult(raw) {
  // A focus change can come with the full card. Losing it would credit the previous card.
  const value = parse(raw, MAX_LINE);
  if (value) return value;
  // Card fields can themselves quote the boot text. Only split after the outer object.
  let quoted = false, depth = 0;
  for (let i = 0; i < raw.length; i++) {
    if (quoted && raw[i] === "\\") { i++; continue; }
    if (raw[i] === '"') quoted = !quoted;
    if (quoted) continue;
    if (raw[i] === "{") depth++;
    if (raw[i] !== "}" || --depth !== 0) continue;
    const tail = raw.slice(i + 1).trimStart();
    if (!/^(?:Desk boot(?:, named task only:| \(session start[,;]|:)|Desk's boot has not finished or did not leave a result\.|Push route and repos for \S+ were not checked in time;)/u.test(tail)) return null;
    return parse(raw.slice(0, i + 1), MAX_LINE);
  }
  return null;
}

function state(sessionId) {
  return { retained: 0, calls: new Map(), target: null, status: null, session: sessionId, produced: [], observedConditions: [], wake: createWakeTracker(sessionId), unsupported: new Set(), unrecognized: false, unrecognizedCondition: false,
    human: null, turn: 0, focusSeq: 0, appliedFocusSeq: 0, declarations: [], answered: false, interrupted: false, cut: null, assistant: null, background: false, final: null, pausedCard: null, priorBlockedClosure: null, turnPause: false, turnResume: false, envelope: false };
}

// Charge the projected text plus a fixed cost per entry, so neither huge values nor
// many tiny ones can fill memory. Never evict an old fact that could change a verdict.
function reserve(s, length) {
  const cost = length + 256;
  s.retained += cost;
  if (s.retained > MAX_RETAINED) throw new TranscriptLimit();
  return cost;
}

function keepEvidence(s, items, item) {
  const encoded = JSON.stringify(item);
  reserve(s, encoded.length);
  // Detach short matches from the potentially multi-megabyte strings they slice.
  items.push(JSON.parse(encoded));
}

function clearPause(s) {
  s.pausedCard = null;
  s.priorBlockedClosure = null;
}

function focusResultMatches(call, resultCard, target) {
  return resultCard === target || call.resultCards?.includes(resultCard) || Boolean(call.target) && resultCard === null;
}

function reopened(s, card) {
  for (const d of s.declarations) if (d.card === card) d.closedAt = null;
}

function applyFocus(s, call, target, status) {
  if (status && !CLOSED.has(status)) reopened(s, target);
  // A closure covers the card it was declared on only until the session moves to another, whichever result lands first.
  for (const d of s.declarations) if (d.source === "closure" && d.turn === s.turn && d.seq < call.focusSeq && d.card !== target) d.left = true;
  if (call.focusSeq < s.appliedFocusSeq) return;
  if (s.target !== target) clearPause(s);
  s.appliedFocusSeq = call.focusSeq;
  s.target = target;
  s.status = status;
  if (s.turnPause || (s.status === "paused" && !s.turnResume)) s.pausedCard = s.target;
}

// What the session said about its own work, in the order it said it: `closure` is a `task_focus` turn_end, `clear` a cleared focus and `reply` a
// legacy `Ending:` line. A call is `open` until a readable result accepts or refuses it. `finished` means its turn ended normally, so an
// interruption can no longer take it back.
function declare(s, declaration) {
  const d = { state: "open", ending: null, left: false, finished: false, turn: s.turn, card: s.target, ...declaration };
  d.cost = reserve(s, JSON.stringify(d).length);
  s.declarations.push(d);
  return d;
}

function keepDeclarations(s, keep) {
  s.declarations = s.declarations.filter(d => {
    if (keep(d)) return true;
    s.retained -= d.cost;
    return false;
  });
}

function settle(s, d, state, ending = null) {
  d.state = state;
  if (ending) d.cost += reserve(s, JSON.stringify(ending).length);
  d.ending = ending;
}

// The accepted closure that answers for the card now in focus, or null. A refused call, or one with no readable result, leaves the ending as it was.
function closureOf(s, turn = s.turn, card = s.target) {
  return s.declarations.findLast(d => d.source === "closure" && d.state === "accepted" && d.turn === turn && !d.left && d.card === card) ?? null;
}

// The declaration that says whether the session is waiting, or null when it has made none.
function standing(s) {
  let now = null;
  for (const d of s.declarations) {
    if (d.source === "clear" && d.state === "refused") continue;
    const sameTurn = now?.turn === d.turn;
    // A refused closure leaves a wait the same turn recorded. After anything else the agent may have tried to wait, so nobody knows.
    if (d.source === "closure" && d.state === "refused" && sameTurn && now.state === "accepted" && now.ending?.kind === "waiting") continue;
    // Ending one card's work in prose doesn't settle an attempt to wait that was made on another.
    if (d.source === "reply" && sameTurn && now.state !== "accepted" && now.card !== d.card && d.ending.kind !== "waiting") continue;
    // Prose never beats the closure of its own card, and only a wait in it is newer than what the turn's other calls settled.
    if (d.source === "reply" && sameTurn && now.source !== "reply"
      && (closureOf(s, d.turn, d.card) || now.state === "accepted" && d.ending.kind !== "waiting")) continue;
    now = d;
  }
  return now;
}

// Anything new from the agent shows that the turn went on after the error or cut-off command that might have ended it.
function wentOn(s) {
  if (s.cut) s.interrupted = false;
  s.cut = null;
}

function answered(s) {
  s.answered = true;
  wentOn(s);
}

function finalReply(s, reply, at) {
  s.final = reply;
  answered(s);
  const ending = endingOf(reply);
  keepDeclarations(s, d => d.source !== "reply" || d.finished || d.turn !== s.turn);
  if (ending) settle(s, declare(s, { source: "reply", seq: s.focusSeq, at }), "accepted", ending);
}

// The next message shows that a turn with a final reply ended. Later turns need only its standing declaration, and the closures that still
// answer for its card when the message starts no new turn. A call with a result still to come can change either.
function finishTurn(s) {
  if (!s.answered) return;
  s.answered = false;
  for (const d of s.declarations) d.finished = true;
  if (s.declarations.some(d => d.state === "open")) return;
  const now = standing(s);
  keepDeclarations(s, d => d === now || d.source === "closure" && d.turn === s.turn);
}

// A turn that gave its final reply was over before the interruption, so what it declared stands.
function interrupt(s) {
  s.interrupted = !s.answered;
  finishTurn(s);
  s.answered = !s.interrupted;
  s.cut = null;
  keepDeclarations(s, d => d.finished);
}

// Whoever sent it, a message after an interruption starts a turn that can finish. Claude Code also adds its own (`meta`) in the middle of one.
function startTurn(s, meta = false) {
  finishTurn(s);
  if (s.cut && !meta) interrupt(s);
  s.interrupted = false;
}

function captureBlockedPause(s) {
  if (!s.target || !PAUSABLE_STATUSES.has(s.status)) return;
  const closure = closureOf(s);
  const prior = closure ? closure.ending : endingOf(s.final);
  if (prior?.kind === "blocked") s.priorBlockedClosure = { card: s.target, ending: prior };
  else if (prior) s.priorBlockedClosure = null;
}

function onHumanTurn(s, content, human) {
  captureBlockedPause(s);
  s.turn++;
  s.human = human;
  s.final = null;
  const intent = classifyPauseIntent(content);
  s.turnPause = intent === "pause";
  s.turnResume = intent === "resume";
  if (s.turnPause && s.target) s.pausedCard = s.target;
  else if (s.turnResume) clearPause(s);
}

function onAutomatedTurn(s, human) {
  s.turn++;
  s.priorBlockedClosure = null;
  s.turnPause = false;
  s.turnResume = false;
  if (text(human)) {
    s.human = human;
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

function commitSha(words, raw) {
  if (!words || words.includes("--dry-run") || words.includes("--web") || words.includes("-w")) return null;
  if (words[0] === "git" && words[1] === "commit") {
    for (const line of outputLines(raw)) { const m = /^\[[^\s\]]+(?: \([^)]*\))? ([0-9a-f]{7,40})\]/iu.exec(line); if (m) return m[1].toLowerCase(); }
  }
  return null;
}

function migrateCard(s, fromCard, toCard) {
  reserve(s, toCard.length);
  if (s.target === fromCard) s.target = toCard;
  if (s.pausedCard === fromCard) s.pausedCard = toCard;
  if (s.priorBlockedClosure?.card === fromCard) s.priorBlockedClosure.card = toCard;
  for (const d of s.declarations) if (d.card === fromCard) d.card = toCard;
  for (const pending of s.calls.values()) {
    const call = pending.call;
    if ((call.target ?? call.card) === fromCard && call.resultCards && !call.resultCards.includes(toCard)) {
      pending.cost += reserve(s, toCard.length);
      call.resultCards.push(toCard);
    }
    if (call.card === fromCard) call.card = toCard;
    if (call.target === fromCard) call.target = toCard;
  }
  for (const item of s.produced) if (item.card === fromCard) item.card = toCard;
  for (const item of s.observedConditions) if (item.card === fromCard) item.card = toCard;
  renameWakeCard(s.wake, fromCard, toCard);
}

function migrateTrack(s, { from, to }) {
  const cards = [s.target, s.pausedCard, s.priorBlockedClosure?.card, ...s.declarations.map(d => d.card), ...s.produced.map(x => x.card), ...s.observedConditions.map(x => x.card),
    ...s.wake.owners.values(), ...[...s.calls.values()].flatMap(({ call }) => [call.card, call.target])];
  for (const card of new Set(cards)) if (card?.startsWith(`${from}/`)) migrateCard(s, card, `${to}/${card.slice(from.length + 1)}`);
}

function toolDone(s, call, failed, content, eventTime, copilotSuccess = false) {
  if (!call) return;
  const raw = resultText(content);
  if (failed) {
    if (call.declaration) settle(s, call.declaration, "refused");
    return;
  }
  const value = call.kind ? deskResult(raw) : null;
  // A result this large that can't be read may have moved the focus, unless a newer focus already stands.
  if (call.kind && !value && raw.length > MAX_RESULT) {
    if (call.focusSeq < s.appliedFocusSeq) return;
    throw Object.assign(new SyntaxError("Check that the Desk tool returned a complete JSON object. Its result could not be read."), { code: "transcript_unreadable" });
  }
  if (value?.error) {
    if (call.declaration) settle(s, call.declaration, "refused");
    if (call.moveTo || call.renameTrack) return;
  }
  const observe = (id, source) => keepEvidence(s, s.observedConditions, { id, source, card: call.card });
  if (SHELL.has(call.name)) {
    const words = simpleCommand(call.command);
    const creation = prCreationResult(words, raw, copilotSuccess);
    const ref = creation?.created ? creation.url.toLowerCase() : commitSha(words, raw);
    if (ref && call.card) keepEvidence(s, s.produced, { ref, card: call.card });
    else if (!ref && !creation && MENTIONS_MUTATOR.test(call.command ?? "")) s.unrecognized = true;
    if (call.card === s.target && (ref || SHELL_MUTATOR.test(call.command ?? ""))) clearPause(s);
    if (words && call.card) observeShellConditions(words, raw, observe, copilotSuccess, creation);
    else if (!words && MENTIONS_GH_CONDITION.test(call.command ?? "")) s.unrecognizedCondition = true;
  } else if (SHELL_RUNNERS.has(call.name)) {
    if (call.card === s.target && SHELL_MUTATOR.test(call.command ?? "")) clearPause(s);
  } else if (call.name === "save_session_automation" || call.name === "get_session_automation") {
    const outcome = recordWakeTool(s.wake, { name: call.name, clear: call.clear, card: call.card, seq: call.seq, eventTime, value: parse(content) });
    if (outcome.kind === "saved") reserve(s, outcome.id.length + (call.card?.length ?? 0));
  } else if (WAKE_TOOL.test(call.name) && !call.kind && !/^(?:get|list)_/u.test(call.name)) {
    if (!s.unsupported.has(call.name)) reserve(s, call.name.length);
    s.unsupported.add(call.name);
  } else if (!call.kind) {
    if (call.card === s.target && MUTATING_TOOLS.has(call.name)) clearPause(s);
    if (call.card) {
      for (const cond of observedConditionsFromTool(call.name, parse(content))) observe(cond.id, cond.source);
    }
  }
  if (!call.kind) return;
  if (call.kind === "task_focus") {
    if (call.clear) {
      if (value?.status !== "cleared") return;
      settle(s, call.declaration, "accepted");
      for (const d of s.declarations) if (d.source === "closure" && d.turn === s.turn && d.seq < call.focusSeq) d.left = true;
      if (call.focusSeq >= s.appliedFocusSeq) {
        s.appliedFocusSeq = call.focusSeq;
        s.target = null; s.status = null; clearPause(s);
      }
      return;
    }
    if (value?.status !== "focused") return;
    const resultCard = text(value.track) && text(value.slug) ? `${value.track}/${value.slug}` : null;
    // Calls sent together can answer in any order, so Desk may name a card whose own focus result hasn't landed yet.
    const focusing = !call.target && resultCard !== null && (s.target === resultCard
      || [...s.calls.values()].some(({ call: other }) => other.kind === "task_focus" && other.target === resultCard && other.focusSeq < call.focusSeq));
    const matches = focusResultMatches(call, resultCard, call.target ?? call.card);
    const target = call.target ?? (matches && call.card ? call.card : focusing ? resultCard : null);
    if (!target) return;
    if (call.declaresEnding && hasOwn(value, "turn_end") && (matches || focusing)) {
      call.declaration.card = target;
      settle(s, call.declaration, "accepted", structuredEnding(value.turn_end));
    }
    applyFocus(s, call, target, value.task_status ?? null);
    return;
  }
  if (call.kind === "track_update") {
    if (call.renameTrack) for (const pending of s.calls.values()) {
      if (pending.call.moveTo?.startsWith(`${call.renameTrack.from}/`)) {
        const destination = `${call.renameTrack.to}/${pending.call.moveTo.slice(call.renameTrack.from.length + 1)}`;
        pending.cost += reserve(s, destination.length);
        pending.call.moveTo = destination;
      }
    }
    if (call.renameTrack) migrateTrack(s, call.renameTrack);
    return;
  }
  if (!call.target) return;
  const closes = value !== null && !value.error && (call.kind === "task_archive" || call.kind === "task_signoff" && value.signoff?.state !== "refused"
    || call.kind === "task_update" && !call.merge && CLOSED.has(call.status) && call.status !== "drafting");
  if (closes) { for (const d of s.declarations) if (d.card === call.target && d.seq <= call.focusSeq) d.closedAt = eventTime; }
  else if (value !== null && !value.error && call.kind === "task_update" && !call.merge && call.status) reopened(s, call.target);
  if (call.kind === "task_create" && call.focus && value?.status === "created") {
    applyFocus(s, call, call.target, call.status ?? "drafting");
    return;
  }
  const focused = call.target === s.target;
  if (call.kind === "task_update" && call.moveTo) migrateCard(s, call.target, call.moveTo);
  if (!focused) return;
  if (call.kind === "task_archive") { s.status = "archived"; return; }
  if (call.kind === "task_signoff") { s.status = value?.signoff?.state === "refused" ? "processing" : "done"; clearPause(s); return; }
  if (call.kind === "task_update") {
    // After a merge the focus is on the keeper, and the call's status was for the card merged into it.
    if (call.merge) return;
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
  if (!match) return { kind: null, name, command: plain(args) && text(args.command) ? args.command : null, clear: plain(args) && args.clear === true };
  if (match[1] === "task_focus" && plain(args) && args.clear === true) return { kind: "task_focus", clear: true, name };
  const moveTo = match[1] === "task_update" && target && plain(args) && (text(args.to_track) || text(args.to_slug) || text(args.into_task))
    ? `${text(args.to_track) ? args.to_track : args.track}/${text(args.into_task) ? args.into_task : text(args.to_slug) ? args.to_slug : args.slug}` : null;
  const renameTrack = match[1] === "track_update" && plain(args) && text(args.slug) && text(args.rename_to) ? { from: args.slug, to: args.rename_to } : null;
  return { kind: match[1], target, name, status: args?.status ?? args?.frontmatter?.status, focus: args?.focus === true, declaresEnding: match[1] === "task_focus" && plain(args) && hasOwn(args, "turn_end"), moveTo, merge: moveTo !== null && text(args.into_task), renameTrack };
}

// A call belongs to the card focused when it was invoked, so a result that lands after focus moved is never credited to the new card.
function started(s, id, call, at) {
  takeCall(s, id);
  if (!call) return;
  // Work after a reply means that reply wasn't the turn's last.
  s.answered = false;
  const seq = call.name === "save_session_automation" || call.name === "get_session_automation" ? nextWakeSeq(s.wake) : 0;
  if (call.kind === "task_focus" || call.kind === "task_create" && call.focus) s.focusSeq++;
  const declaration = call.declaresEnding || call.kind === "task_focus" && call.clear
    ? declare(s, { source: call.clear ? "clear" : "closure", seq: s.focusSeq, card: call.target ?? s.target, at }) : null;
  if (declaration) s.final = null;
  const pending = { ...call, card: s.target, ...(call.kind === "task_focus" && !call.clear ? { resultCards: [call.target ?? s.target] } : {}), seq, focusSeq: s.focusSeq };
  const cost = reserve(s, JSON.stringify([id, pending]).length);
  s.calls.set(id, { call: { ...pending, declaration }, cost });
}

function takeCall(s, id) {
  const pending = s.calls.get(id);
  if (!pending) return null;
  s.calls.delete(id);
  s.retained -= pending.cost;
  return pending.call;
}

function copilot(s, e, payload, eventTime) {
  const d = e.data ?? {};
  if (e.agentId || d.agentId || d.parentToolCallId) return;
  if (e.type === "session.start" || e.type === "session.resume") s.envelope = matchesCopilotSession(e, s.envelope, payload.sessionId, payload.cwd);
  if (e.type === "user.message") {
    startTurn(s);
    const handoff = (text(d.source) && /^agent-/iu.test(d.source)) || isScheduledWake(d);
    if (!handoff && text(d.content) && d.content.includes(TAG)) {
      // A correction an older release sent as a prompt is not a person's turn.
      if (text(d.interactionId)) s.human = d.interactionId;
    } else if (d.isAutopilotContinuation === true) {
      onAutomatedTurn(s, d.interactionId);
    } else if (handoff && text(d.content) && text(d.interactionId)) {
      onAutomatedTurn(s, d.interactionId);
    } else if (!d.source && text(d.content) && text(d.interactionId)) {
      onHumanTurn(s, d.content, d.interactionId);
    }
    // Copilot can answer such a message under an interaction id the message didn't carry.
    s.background = !text(d.interactionId) || d.interactionId !== s.human;
  }
  if (e.type === "abort" || e.type === "session.shutdown" && !text(s.final) && !s.answered) interrupt(s);
  // Copilot often carries on after an error, so only the next message, with nothing new from the agent first, shows that the turn ended there.
  if (e.type === "session.error" && !s.answered && !s.interrupted) { s.interrupted = true; s.cut = "error"; }
  if (e.type === "tool.execution_start" || e.type === "assistant.message") wentOn(s);
  if (e.type === "tool.execution_start") started(s, d.toolCallId, callOf(d.toolName, d.arguments), eventTime);
  if (e.type === "tool.execution_complete") {
    toolDone(s, takeCall(s, d.toolCallId), d.success === false || d.result?.isError === true, d.result?.content, eventTime, d.success === true);
  }
  if (e.type === "assistant.message" && !d.toolRequests?.length && text(d.content) && d.content.trim()) {
    if (d.interactionId === s.human || s.background && (s.final === null || endingOf(d.content))) finalReply(s, d.content, eventTime);
    else answered(s);
  }
  // task_complete ends the interaction without a final assistant.message.
  if (e.type === "session.task_complete" && d.success === true && s.human && (d.interactionId === undefined || d.interactionId === s.human || s.background)) {
    finalReply(s, text(d.summary) ? d.summary : "", eventTime);
  }
}

function claude(s, e, payload, eventTime) {
  if (e.isSidechain || e.agentId) return;
  if (e.sessionId && e.sessionId !== payload.session_id) return;
  if (e.cwd === payload.cwd && e.sessionId === payload.session_id) s.envelope = true;
  const blocks = e.message?.content;
  const content = text(blocks) ? blocks : Array.isArray(blocks) ? blocks.filter(x => x?.type === "text" && text(x.text)).map(x => x.text).join("\n") : "";
  if (e.type === "user") {
    const stopped = content.startsWith("[Request interrupted by user");
    if (!stopped && (text(blocks) || Array.isArray(blocks) && blocks.some(x => x?.type !== "tool_result"))) startTurn(s, e.isMeta === true && e.promptSource !== "system");
    if (!e.isMeta && !e.isCompactSummary && !["system", "sdk"].includes(e.promptSource) && e.origin?.kind === "human"
      && (text(blocks) || Array.isArray(blocks) && blocks.some(x => ["text", "image"].includes(x?.type)))) {
      onHumanTurn(s, content, "human");
    }
    if (stopped) interrupt(s);
  }
  // A command can be cut off while its turn goes on, so only the next message, with nothing new from the agent first, shows that the turn ended there.
  // One assistant message can be written as several lines, so another line of the message that ran the command isn't new.
  if (e.toolUseResult?.interrupted) s.cut = "tool";
  if (e.type === "assistant") {
    if (s.cut && (!text(e.message?.id) || e.message.id !== s.assistant)) wentOn(s);
    s.assistant = e.message?.id ?? null;
  }
  if (e.message?.stop_reason === "refusal") interrupt(s);
  if (e.type === "assistant" && Array.isArray(blocks)) {
    for (const b of blocks) if (b.type === "tool_use") started(s, b.id, callOf(b.name, b.input), eventTime);
    if (["end_turn", "stop_sequence"].includes(e.message?.stop_reason)) {
      const replyText = blocks.filter(x => x?.type === "text" && text(x.text)).map(x => x.text).join("\n");
      if (replyText.trim()) finalReply(s, replyText, eventTime);
    }
  }
  if (e.type === "user" && Array.isArray(blocks)) for (const b of blocks) {
    if (b.type !== "tool_result") continue;
    toolDone(s, takeCall(s, b.tool_use_id), b.is_error === true, b.content, eventTime);
  }
}

const SESSION_ID = /^(?!\.+$)[\w.-]{1,128}$/u;

// Declared intent is not proof of a registered wake or a verified external condition.
function sessionWait(ending, at) {
  if (!ending) return { version: 1, state: "unknown", why: "no_turn_end_declaration" };
  if (ending.kind === "blocked") return { version: 1, state: "unknown", why: "blocked_without_check" };
  if (ending.kind !== "waiting") return { version: 1, state: "clear" };
  const f = ending.fields;
  const next = readWaitTime(f.expires ?? "", at);
  if (!f.on || !f.blocks || next.why) return { version: 1, state: "unknown", why: "invalid_wait_declaration" };
  return { version: 1, state: "waiting", on: f.on, next_check: new Date(next.at).toISOString() };
}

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

// Why a transcript could not be read, without any of its content: the stage, the line number and byte offset, and the error's name. A handler
// error also names its first frame in this file, since its message may quote no content but its place says which host shape broke the gate.
function errorDetail(error, where, parsed = false) {
  if (!parsed && error instanceof SyntaxError) return `${where} is not JSON (${error.name})`;
  if (!parsed && error instanceof TypeError && error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") return `${where} is not UTF-8`;
  const frame = String(error?.stack ?? "").split("\n").find(line => line.includes("turn-end-gate.cjs"));
  // Built from parts, so no piece of the install path (which may hold spaces and a user name) gets through.
  const place = frame?.match(/turn-end-gate\.cjs:\d+:\d+/u)?.[0];
  const fn = frame?.trim().match(/^at ([\w$.]+) \(/u)?.[1];
  const at = place ? ` at ${fn ? `${fn} (${place})` : place}` : "";
  return `${where} broke the gate (${error?.name ?? "error"}${at})`;
}

// The gate runs in its own child. Scan in order: focus and proof can be arbitrarily far apart.
// Bound a record before decoding it (readline would first accumulate the whole line).
// Returns null, a diagnostic code, or { code, detail } when the code needs its reason to be diagnosable.
async function readTranscript(log, home, giveUpAt, visit) {
  // The gate child runs on the host's Node, which may not support require(esm).
  const { EXACT, sameFile } = await import("../../mcp/src/util/file-identity.js");
  const stat = await fs.promises.lstat(log, EXACT);
  if (!stat.isFile()) return { code: "transcript_unreadable", detail: "the transcript is not a regular file" };
  const actual = await fs.promises.realpath(log);
  if (!actual.startsWith(await fs.promises.realpath(home) + path.sep)) return "foreign_transcript";
  // Claude Code adds lines to the transcript while its Stop hooks run. Only what was there at the start is read, so a file that grew is still good.
  const intact = other => sameFile(stat, other) && (other.size > stat.size || (other.size === stat.size && other.mtimeNs === stat.mtimeNs));
  const changed = (when, other) => ({ code: "transcript_unreadable", detail: `the transcript was ${!sameFile(stat, other) ? "replaced by another file" : other.size < stat.size ? `shortened from ${stat.size} to ${other.size} bytes` : "rewritten at the same size"} ${when}` });
  const size = Number(stat.size);
  if (!Number.isSafeInteger(size)) return "transcript_limit";
  const buffer = Buffer.allocUnsafe(Math.min(size, MAX_LINE + 1));
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let line = 0, offset = 0;
  const consume = bytes => {
    line += 1;
    const where = `line ${line} (byte ${offset})`;
    offset += bytes.length + 1;
    let value;
    try {
      const text = decoder.decode(bytes);
      if (!text.trim()) return;
      value = JSON.parse(text);
    } catch (error) {
      throw Object.assign(error, { transcriptDetail: errorDetail(error, where) });
    }
    try { visit(value); } catch (error) {
      if (error instanceof TranscriptLimit) throw error;
      const detail = error?.code === "transcript_unreadable" ? `${where} holds a Desk tool result that is not complete JSON` : errorDetail(error, where, true);
      throw Object.assign(error, { transcriptDetail: detail });
    }
  };
  const fd = fs.openSync(log, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, EXACT);
    if (!intact(opened)) return changed("before it was opened", opened);
    let pending = 0, remaining = size;
    while (remaining > 0) {
      if (Date.now() >= giveUpAt) return "deadline";
      const n = fs.readSync(fd, buffer, pending, Math.min(remaining, READ_BYTES, buffer.length - pending));
      if (!n) return { code: "transcript_unreadable", detail: `the transcript ended ${remaining} bytes early, at byte ${size - remaining} of ${size}` };
      remaining -= n;
      const bytes = buffer.subarray(0, pending + n);
      let start = 0;
      for (let end = bytes.indexOf(10, pending); end !== -1; end = bytes.indexOf(10, start)) {
        if (Date.now() >= giveUpAt) return "deadline";
        consume(bytes.subarray(start, end));
        start = end + 1;
      }
      pending = bytes.length - start;
      if (pending > MAX_LINE) return "transcript_limit";
      if (pending > 0 && start) bytes.copy(buffer, 0, start);
    }
    if (Date.now() >= giveUpAt) return "deadline";
    const after = fs.lstatSync(log, EXACT);
    if (!intact(after)) return changed("while it was read", after);
    if (pending) try {
      consume(buffer.subarray(0, pending));
    } catch (error) {
      // The start fell inside a line the host was still writing, which came after the turn's reply.
      if (after.size === stat.size || !(error instanceof SyntaxError || error instanceof TypeError)) {
        if (error.transcriptDetail) error.transcriptDetail = `${error.transcriptDetail}; it is the last line and has no line ending`;
        throw error;
      }
    }
    return Date.now() >= giveUpAt ? "deadline" : null;
  } finally {
    fs.closeSync(fd);
  }
}

async function checkTurnEnd({ host, payload, env = process.env, now = Date.now, giveUpAt = Infinity, endedAt = Date.now() }) {
  if (!plain(payload) || !["copilot", "claude"].includes(host)) return { status: "excluded" };
  if (env.DESK_FACTORY_HEADLESS && env.DESK_FACTORY_HEADLESS !== "0") return { status: "excluded" };
  if (payload.agentId || payload.agent_id || payload.agent_transcript_path || payload.parent_thread_id || payload.error) return { status: "excluded" };
  if (host === "copilot" ? payload.stopReason !== "end_turn" || payload.reason : payload.hook_event_name !== "Stop" || (payload.stop_reason && payload.stop_reason !== "end_turn")) return { status: "excluded" };
  const id = host === "copilot" ? payload.sessionId : payload.session_id;
  const log = host === "copilot" ? payload.transcriptPath : payload.transcript_path;
  if (!UUID.test(id ?? "") || !text(log) || !path.isAbsolute(log) || !text(payload.cwd) || !path.isAbsolute(payload.cwd)) return failure("invalid_identity");
  const s = state(id);
  // The ledger says when an ending could not be judged, so a gate that stopped working doesn't look like one with nothing to say. It names the card
  // only when the transcript showed an open one.
  const cannotJudge = (code, detail = null) => {
    const card = s.target && !CLOSED.has(s.status) ? s.target : null;
    record(env, { session: id, host, at: new Date(now()).toISOString(), card, ...(card === null ? {} : { card_status: s.status }), session_wait: { version: 1, state: "unknown", why: code }, ending: { kind: "unverified", why: `Desk could not judge this ending (${code})` }, ...(detail ? { detail } : {}) });
    return { ...failure(code), ...(card === null ? {} : { card }) };
  };
  const home = host === "copilot" ? env.COPILOT_HOME || path.join(env.HOME || "", ".copilot") : path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || "", ".claude"), "projects");
  const expected = host === "copilot" ? path.join(home, "session-state", id, "events.jsonl") : null;
  if (expected ? path.resolve(log) !== path.resolve(expected) : !path.resolve(log).startsWith(path.resolve(home) + path.sep) || path.basename(log) !== `${id}.jsonl`) return cannotJudge("foreign_transcript");
  const until = host === "copilot" ? payload.timestamp : endedAt;
  if (!Number.isSafeInteger(until) || until < 0) return cannotJudge("invalid_timestamp");
  try {
    const diagnostic = await readTranscript(log, home, giveUpAt, e => {
      const time = Date.parse(e.timestamp);
      // Claude Code writes some lines (mode, last-prompt, permission-mode) with no timestamp; none of them is part of a turn.
      if (!Number.isFinite(time) || time > until) return;
      if (host === "copilot") copilot(s, e, payload, time); else claude(s, e, payload, time);
    });
    if (diagnostic) return typeof diagnostic === "string" ? cannotJudge(diagnostic) : cannotJudge(diagnostic.code, diagnostic.detail);
    if (host === "claude" && text(payload.last_assistant_message) && payload.last_assistant_message !== s.final) finalReply(s, payload.last_assistant_message, until);
  } catch (error) {
    if (error instanceof TranscriptLimit) return cannotJudge("transcript_limit");
    return cannotJudge("transcript_unreadable", error?.transcriptDetail ?? errorDetail(error, "reading the transcript", true));
  }
  if (!s.envelope) return cannotJudge("foreign_session");
  if (!s.human || s.interrupted) return { status: "no_open_job", judged: false };
  const at = now();
  const entry = { session: id, host, at: new Date(at).toISOString(), turn_ended_at: new Date(until).toISOString(), card: s.target, card_status: s.status };
  const final = host === "claude" ? payload.last_assistant_message : s.final;
  if (!text(final)) return cannotJudge("final_reply_unavailable");
  const closure = closureOf(s);
  const ending = closure ? closure.ending : endingOf(final);
  let resolvedPeople = null;
  const people = () => (resolvedPeople ??= resolveAuthoritativePeople({ cwd: payload.cwd, env }));
  const evidenceFor = card => ({
    tools: s.produced.filter(x => x.card === card).map(x => x.ref),
    wakes: activeWakesForCard(s.wake, card, at),
    conditions: s.observedConditions.filter(x => x.card === card),
    people: [],
  });
  const noOpenJob = !s.target || CLOSED.has(s.status);
  const declaration = standing(s);
  entry.session_wait = !declaration ? noOpenJob ? { version: 1, state: "clear" } : sessionWait(null, at)
    : declaration.source === "clear" && declaration.state === "accepted" ? { version: 1, state: "clear" }
    : declaration.ending ? sessionWait(declaration.ending, declaration.at)
    : { version: 1, state: "unknown", why: "invalid_wait_declaration" };
  if (entry.session_wait.state === "clear" && declaration?.ending && !judge(declaration.ending, evidenceFor(declaration.card), at, true).ok) {
    entry.session_wait = { version: 1, state: "unknown", why: "unverified_turn_end" };
  }
  // Session intent can belong to A while the current job is B; A's proof never closes B.
  const evidence = { ...evidenceFor(s.target), people: ending?.kind === "blocked" ? people() : [] };
  const verdict = judge(ending, evidence, at, true);
  // The next prompt is the first chance to tell the agent anything about the wait it left, and a background turn can end before one comes.
  const wait = entry.session_wait.state === "waiting" && declaration.closedAt
    ? { key: `closed ${declaration.closedAt}`, text: `End the wait on ${entry.session_wait.on} with task_focus clear: true if it is over. You closed ${declaration.card}, but this session is still recorded as waiting, so cleanup keeps it. If you are still waiting, leave it. Answer the new message first, and keep this note out of your reply.` }
    : (noOpenJob || verdict.ok) && declaration?.ending?.kind === "waiting" && entry.session_wait.state === "unknown"
      ? { key: `unrecorded ${declaration.at}`, text: `Record your wait again if it still holds. Desk could not record it: ${judge(declaration.ending, {}, declaration.at, true).why}. Call task_focus with a turn_end object. Answer the new message first, and keep this note out of your reply.` }
      : null;
  const done = result => ({ ...result, ...(wait ? { wait } : {}) });
  if (noOpenJob) {
    const res = record(env, entry);
    return res.ok ? done({ status: "no_open_job" }) : { ...failure(res.code), ...(s.target ? { card: s.target } : {}) };
  }
  if (!verdict.ok && ending?.kind === "waiting" && s.unsupported.size) verdict.why += `; ${[...s.unsupported].join(", ")} registered something this gate cannot confirm (only save_session_automation is supported), so it counts as unverified`;
  if (!verdict.ok && ending?.kind === "waiting" && s.unrecognizedCondition && hasOwn(ending.fields, "condition")) verdict.why += "; a shell command here mentioned gh pr, gh run, gh issue or gh ouro-pr but was not a single simple command (no &&, ;, pipes, substitutions, redirection or wrappers), so its output counts as unverified";
  if (!verdict.ok && ending?.kind === "done" && s.unrecognized) verdict.why += "; a shell command here mentioned gh pr create, gh ouro-pr or git commit but was not a single simple command (no &&, ;, pipes, substitutions, redirection or wrappers), so its output counts as unverified";
  if (verdict.ok) {
    const res = record(env, { ...entry, ending: verdict.record });
    return res.ok ? done({ status: "complete" }) : { ...failure(res.code), card: s.target };
  }
  const paused = s.pausedCard === s.target
    || (s.priorBlockedClosure !== null
      && s.priorBlockedClosure.card === s.target
      && PAUSABLE_STATUSES.has(s.status)
      && judge(s.priorBlockedClosure.ending, { ...evidence, people: people() }, at, true).ok);
  if (paused) {
    const res = record(env, { ...entry, session_wait: entry.session_wait.state !== "unknown" ? entry.session_wait : { version: 1, state: "unknown", why: "paused_without_wait" } });
    return res.ok ? done({ status: "paused" }) : { ...failure(res.code), card: s.target };
  }
  const res = record(env, { ...entry, ending: { kind: "unverified", why: verdict.why } });
  const declaredAt = (closure ?? s.declarations.findLast(d => d.source === "reply" && d.turn === s.turn))?.at ?? at;
  if (res.ok && ending?.kind === "waiting" && sessionWait(ending, declaredAt).state === "waiting" && !ending.fields.wake) return done({ status: "unverified" });
  return done({ status: "unverified", ...(res.ok ? {} : { diagnostic: res.code }), note:
    `Record where your open card stands, unless the new message settles it. Your last turn ended with ${s.target} open: ${verdict.why}. Answer the new message first. Then carry on with the card's ready work, or call task_focus with a turn_end object ("done", "waiting", "blocked" or "no_ready_work"). Keep this note out of your reply.` });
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
module.exports = { checkTurnEnd, classifyPauseIntent, endingOf, errorDetail, judge, headlessCheck, record };
