"use strict";

// PreToolUse guard for alternate local write paths (Copilot: create, edit, apply_patch, sql, image tools;
// Claude Code: Write, Edit, MultiEdit). Host session folders and host session SQL tables vanish with the session and
// cannot be recovered by another session, so durable user decisions, changing preferences, scope, acceptance criteria,
// proposals and pause state written only there are lost. Scratch calculations and host metadata stay quiet; durable
// writes are never blocked (permissionDecision: "allow") and receive one concise note pointing to the shared desk first,
// while honoring explicit no-write, keeping sensitive content outside Git, and distinguishing local pending from verified
// publication on main. Fail-open: any problem leaves the call as it was.

const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const DURABLE_EXT = /\.(?:md|markdown|png|jpe?g|gif|webp|svg|pdf|csv|json|html)$/iu;
const MARKDOWN_EXT = /\.(?:md|markdown)$/iu;
const COPILOT_SUBFOLDER = /^[^/]+\/(?:files|images|checkpoints|research)\/.+$/u;
const COPILOT_TOP_MD = /^[^/]+\/[^/]+\.(?:md|markdown)$/iu;
const CLAUDE_PLANS = /^plans\/.+$/u;
const CLAUDE_PROJECT_MEMORY = /^projects\/[^/]+\/memory\/.+$/u;
const CLAUDE_PROJECT_MD = /^projects\/[^/]+\/[^/]+\.(?:md|markdown)$/iu;
const SQL_TOOL = /(?:^|[^a-z_])sql$/iu;
const PATCH_TOOL = /(?:^|[^a-z_])apply_patch$/iu;
const PATCH_FILE_HEADER = /^\*\*\* (?:Add File|Update File|Move to):\s*(.+?)\s*$/gmu;
const WIN_DRIVE = /^[A-Za-z]:[\\/]/u;
const MAX_STDIN = 262144;

const BUILTIN_SCRATCH_TABLES = new Set(["todos", "todo_deps"]);

const STRONG_DURABLE_TABLE_TOKENS = new Set([
  "decision", "decisions",
  "preference", "preferences", "pref", "prefs",
  "acceptance", "criteria",
  "proposal", "proposals",
  "ruling", "rulings",
  "guidance", "direction",
  "approval", "approvals", "approved", "signoff",
  "handoff", "handoffs",
  "checkpoint", "checkpoints",
  "canvas",
  "tradeoff", "tradeoffs",
  "agreement", "agreements",
  "adr", "adrs",
]);

const MODERATE_DURABLE_TABLE_TOKENS = new Set([
  "scope", "requirement", "requirements",
  "constraint", "constraints",
  "spec", "specs", "design",
  "pause", "paused",
  "notes", "policy", "policies",
  "roadmap",
]);

const SCRATCH_CALC_TOKENS = new Set([
  "count", "counts", "total", "totals", "stat", "stats",
  "metric", "metrics", "timing", "timings", "benchmark", "benchmarks",
  "token", "tokens", "file", "files", "path", "paths",
  "csv", "cache", "batch", "scratch", "tmp", "temp",
  "calc", "matrix", "histogram", "sum", "sums", "avg", "averages",
]);

const DURABLE_SQL_SIGNAL = new RegExp(
  [
    "acceptance[\\s_-]+criteria",
    "approved[\\s_-]+direction",
    "(?:operator|user|human|design|product|scope|latest|final|approved)[\\s_-]+(?:decision|decisions|preference|preferences|direction|guidance|ruling|rulings|approval|approvals|constraint|constraints|proposal|proposals|scope|requirement|requirements|notes)",
    "(?:preference|scope|direction)[\\s_-]+(?:change|changed|update|updated|shift|shifted)",
    "pause[\\s_-]+(?:state|reason|execution|status)|execution[\\s_-]+paused",
    "open[\\s_-]+proposals?",
    "decision[\\s_-]+(?:log|record|history|summary)",
    "durable[\\s_-]+(?:notes?|decisions?|guidance|context)",
  ].join("|"),
  "iu",
);

const SENSITIVE_CONTENT = new RegExp(
  [
    "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----",
    "\\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\\b",
    "\\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd)\\s*[:=]\\s*['\"]?[A-Za-z0-9_./+=-]{8,}",
    "\\bauthorization\\s*[:=]\\s*['\"]?bearer\\s+\\S+",
    "\\b(?:customer\\s+(?:data|pii|records?)|raw\\s+(?:private\\s+)?transcript|social\\s+security|ssn)\\b",
  ].join("|"),
  "iu",
);

const IDENT = `(?:"(?:""|[^"])+"|` + "`(?:``|[^`])+`" + `|\\[[^\\]]+\\]|[A-Za-z_][\\w$]*)`;
const QUALIFIED_IDENT = `((?:${IDENT}\\s*\\.\\s*)?${IDENT})`;
const SQL_WRITE_PATTERNS = [
  new RegExp(`^CREATE\\s+(?:TEMP(?:ORARY)?\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${QUALIFIED_IDENT}`, "iu"),
  new RegExp(`^INSERT\\s+(?:OR\\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\\s+)?INTO\\s+${QUALIFIED_IDENT}`, "iu"),
  new RegExp(`^REPLACE\\s+INTO\\s+${QUALIFIED_IDENT}`, "iu"),
  new RegExp(`^UPDATE\\s+(?:OR\\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\\s+)?${QUALIFIED_IDENT}`, "iu"),
  new RegExp(`^ALTER\\s+TABLE\\s+${QUALIFIED_IDENT}`, "iu"),
];

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function pathOps(sample) {
  return process.platform === "win32" || (typeof sample === "string" && WIN_DRIVE.test(sample)) ? path.win32 : path;
}

function relativeUnder(root, candidate, cwd, ops) {
  const resolvedRoot = ops.resolve(root);
  const resolvedTarget = ops.isAbsolute(candidate) ? ops.resolve(candidate) : cwd ? ops.resolve(cwd, candidate) : ops.resolve(candidate);
  const prefix = resolvedRoot.endsWith(ops.sep) ? resolvedRoot : resolvedRoot + ops.sep;
  const caseInsensitive = ops === path.win32;
  const a = caseInsensitive ? resolvedTarget.toLowerCase() : resolvedTarget;
  const b = caseInsensitive ? prefix.toLowerCase() : prefix;
  if (!a.startsWith(b)) return null;
  return {
    resolved: resolvedTarget,
    rel: resolvedTarget.slice(prefix.length).replace(/\\/gu, "/"),
  };
}

function candidateFilePaths(args, toolName) {
  const out = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value !== "string" || value.length === 0 || value.length > 4096 || value.includes("\n")) return;
    if (seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  for (const value of Object.values(args)) {
    if (typeof value !== "string") continue;
    if (!value.includes("\n")) {
      add(value);
      continue;
    }
    if (PATCH_TOOL.test(toolName || "") || value.includes("*** Begin Patch") || value.includes("*** Add File:") || value.includes("*** Update File:")) {
      PATCH_FILE_HEADER.lastIndex = 0;
      let match;
      while ((match = PATCH_FILE_HEADER.exec(value)) !== null) {
        add(match[1].trim());
      }
    }
  }
  return out;
}

/** Durable draft artifacts under a host session or plan/memory folder named in the tool call arguments. */
function durablePaths(args, { toolName = "", cwd = "", env = process.env, homeDir = os.homedir() } = {}) {
  const found = [];
  const seen = new Set();
  const candidates = candidateFilePaths(args, toolName);
  for (const raw of candidates) {
    const ops = pathOps(raw);
    const copilotHome = env.COPILOT_HOME || ops.join(homeDir, ".copilot");
    const copilotRoot = ops.resolve(copilotHome, "session-state");
    const claudeRoot = ops.resolve(env.CLAUDE_CONFIG_DIR || ops.join(homeDir, ".claude"));
    const codexRoot = ops.resolve(env.CODEX_HOME || ops.join(homeDir, ".codex"), "sessions");

    const copilotRel = relativeUnder(copilotRoot, raw, cwd, ops);
    if (copilotRel !== null) {
      const matched =
        (COPILOT_SUBFOLDER.test(copilotRel.rel) && DURABLE_EXT.test(copilotRel.rel)) ||
        COPILOT_TOP_MD.test(copilotRel.rel);
      if (matched && !seen.has(copilotRel.resolved)) {
        seen.add(copilotRel.resolved);
        found.push(copilotRel.resolved);
      }
      continue;
    }

    const claudeRel = relativeUnder(claudeRoot, raw, cwd, ops);
    if (claudeRel !== null) {
      const matched =
        (CLAUDE_PLANS.test(claudeRel.rel) && DURABLE_EXT.test(claudeRel.rel)) ||
        (CLAUDE_PROJECT_MEMORY.test(claudeRel.rel) && DURABLE_EXT.test(claudeRel.rel)) ||
        (CLAUDE_PROJECT_MD.test(claudeRel.rel) && MARKDOWN_EXT.test(claudeRel.rel));
      if (matched && !seen.has(claudeRel.resolved)) {
        seen.add(claudeRel.resolved);
        found.push(claudeRel.resolved);
      }
      continue;
    }

    const codexRel = relativeUnder(codexRoot, raw, cwd, ops);
    if (codexRel !== null && DURABLE_EXT.test(codexRel.rel) && !seen.has(codexRel.resolved)) {
      seen.add(codexRel.resolved);
      found.push(codexRel.resolved);
    }
  }
  return found;
}

/** Strips SQL line and block comments while preserving single-quoted, double-quoted, backtick and bracketed strings. */
function stripSqlComments(sql) {
  let out = "";
  const len = sql.length;
  for (let i = 0; i < len; i += 1) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : "";
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = sql[i];
        out += c;
        if (c === quote) {
          if (i + 1 < len && sql[i + 1] === quote) {
            i += 1;
            out += sql[i];
          } else {
            break;
          }
        }
        i += 1;
      }
      continue;
    }
    if (ch === "[") {
      out += ch;
      i += 1;
      while (i < len) {
        out += sql[i];
        if (sql[i] === "]") break;
        i += 1;
      }
      continue;
    }
    if (ch === "-" && next === "-") {
      out += " ";
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      if (i < len && sql[i] === "\n") out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      out += " ";
      i += 2;
      while (i + 1 < len && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Splits comment-stripped SQL into statements on `;` outside quotes and brackets. */
function splitSqlStatements(sql) {
  const statements = [];
  let current = "";
  const len = sql.length;
  for (let i = 0; i < len; i += 1) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      current += ch;
      i += 1;
      while (i < len) {
        const c = sql[i];
        current += c;
        if (c === quote) {
          if (i + 1 < len && sql[i + 1] === quote) {
            i += 1;
            current += sql[i];
          } else {
            break;
          }
        }
        i += 1;
      }
      continue;
    }
    if (ch === "[") {
      current += ch;
      i += 1;
      while (i < len) {
        current += sql[i];
        if (sql[i] === "]") break;
        i += 1;
      }
      continue;
    }
    if (ch === ";") {
      const trimmed = current.trim();
      if (trimmed !== "") statements.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail !== "") statements.push(tail);
  return statements;
}

/** Advances past a leading `WITH [RECURSIVE] cte AS (...) [, ...]` clause and returns the main statement, or the input unchanged. */
function skipLeadingWith(statement) {
  if (!/^WITH\b/iu.test(statement)) return statement;
  let i = 4;
  const len = statement.length;
  const skipWs = () => { while (i < len && /\s/u.test(statement[i])) i += 1; };
  const skipQuoted = (quote) => {
    i += 1;
    while (i < len) {
      if (statement[i] === quote) {
        if (i + 1 < len && statement[i + 1] === quote) i += 2;
        else { i += 1; break; }
      } else {
        i += 1;
      }
    }
  };
  const skipBalancedParens = () => {
    if (statement[i] !== "(") return false;
    let depth = 0;
    while (i < len) {
      const c = statement[i];
      if (c === "'" || c === '"' || c === "`") { skipQuoted(c); continue; }
      if (c === "[") { while (i < len && statement[i] !== "]") i += 1; if (i < len) i += 1; continue; }
      if (c === "(") depth += 1;
      else if (c === ")") {
        depth -= 1;
        i += 1;
        if (depth === 0) return true;
        continue;
      }
      i += 1;
    }
    return false;
  };
  const skipIdent = () => {
    skipWs();
    if (i >= len) return false;
    const c = statement[i];
    if (c === '"' || c === "`") { skipQuoted(c); return true; }
    if (c === "[") { while (i < len && statement[i] !== "]") i += 1; if (i < len) { i += 1; return true; } return false; }
    const start = i;
    while (i < len && /[\w$]/u.test(statement[i])) i += 1;
    return i > start;
  };

  skipWs();
  if (/^RECURSIVE\b/iu.test(statement.slice(i))) i += 9;
  while (i < len) {
    if (!skipIdent()) return statement;
    skipWs();
    if (statement[i] === "(" && !skipBalancedParens()) return statement;
    skipWs();
    if (!/^AS\b/iu.test(statement.slice(i))) return statement;
    i += 2;
    skipWs();
    if (/^(?:NOT\s+)?MATERIALIZED\b/iu.test(statement.slice(i))) {
      i += /^(?:NOT\s+)?MATERIALIZED\b/iu.exec(statement.slice(i))[0].length;
      skipWs();
    }
    if (!skipBalancedParens()) return statement;
    skipWs();
    if (statement[i] === ",") { i += 1; continue; }
    return statement.slice(i).trim();
  }
  return statement;
}

function unquoteSqlIdent(qualified) {
  // Split on `.` outside quotes to keep only the table name without schema prefix (`main.foo` -> `foo`).
  let last = "";
  let current = "";
  for (let i = 0; i < qualified.length; i += 1) {
    const ch = qualified[i];
    if (ch === '"' || ch === "`") {
      const q = ch;
      current += ch;
      i += 1;
      while (i < qualified.length) {
        current += qualified[i];
        if (qualified[i] === q) {
          if (i + 1 < qualified.length && qualified[i + 1] === q) {
            i += 1;
            current += qualified[i];
          } else break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "[") {
      while (i < qualified.length) {
        current += qualified[i];
        if (qualified[i] === "]") break;
        i += 1;
      }
      continue;
    }
    if (ch === ".") {
      last = current;
      current = "";
      continue;
    }
    current += ch;
  }
  const raw = (current || last).trim();
  if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).replace(/""/gu, '"').trim();
  if (raw.startsWith("`") && raw.endsWith("`")) return raw.slice(1, -1).replace(/``/gu, "`").trim();
  if (raw.startsWith("[") && raw.endsWith("]")) return raw.slice(1, -1).trim();
  return raw;
}

function writeTargetOf(statement) {
  const main = skipLeadingWith(statement);
  for (const pattern of SQL_WRITE_PATTERNS) {
    const match = pattern.exec(main);
    if (match) return unquoteSqlIdent(match[1]);
  }
  return null;
}

function isDurableSqlTable(tableName) {
  const lower = tableName.toLowerCase();
  if (BUILTIN_SCRATCH_TABLES.has(lower)) return false;
  const tokens = tableName
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.some((t) => STRONG_DURABLE_TABLE_TOKENS.has(t))) return true;
  if (tokens.includes("open") && tokens.includes("questions")) return true;
  if (tokens.includes("operator") && (tokens.includes("rules") || tokens.includes("feedback") || tokens.includes("state"))) return true;
  const hasModerate = tokens.some((t) => MODERATE_DURABLE_TABLE_TOKENS.has(t));
  if (!hasModerate) return false;
  if (tokens.some((t) => SCRATCH_CALC_TOKENS.has(t))) return false;
  return true;
}

/** Non-scratch SQL write targets that appear to store durable user decisions, preferences, scope, proposals or pause state. */
function durableSqlTargets(args) {
  if (typeof args.query !== "string" || args.query.trim() === "") return [];
  const description = typeof args.description === "string" ? args.description : "";
  const descriptionDurable = DURABLE_SQL_SIGNAL.test(description);
  const cleaned = stripSqlComments(args.query);
  const statements = splitSqlStatements(cleaned);
  const matched = [];
  const seen = new Set();
  for (const stmt of statements) {
    const target = writeTargetOf(stmt);
    if (!target) continue;
    const key = target.toLowerCase();
    if (BUILTIN_SCRATCH_TABLES.has(key)) continue;
    if (isDurableSqlTable(target) || DURABLE_SQL_SIGNAL.test(stmt) || descriptionDurable) {
      if (!seen.has(key)) {
        seen.add(key);
        matched.push(target);
      }
    }
  }
  return matched;
}

function looksSensitive(args) {
  const inspect = (value) => {
    if (typeof value === "string") return SENSITIVE_CONTENT.test(value);
    if (Array.isArray(value)) return value.some(inspect);
    if (isRecord(value)) return Object.values(value).some(inspect);
    return false;
  };
  return inspect(args);
}

/** The focused task's desk folder for this Copilot session, or null. Reads the session's own history through the runtime's focus finder. */
async function focusedFolder({ sessionId, cwd, env, homeDir }) {
  if (typeof sessionId !== "string" || !/^[\w-]+$/u.test(sessionId)) return null;
  const runtime = (name) => import(pathToFileURL(path.join(__dirname, "..", "..", "mcp", "src", "runtime", name)).href);
  const activity = await runtime("session-activity.js");
  const cards = await runtime("focused-card.js");
  const dir = path.join(activity.sessionStateDir(env), sessionId);
  const { focus } = await activity.findFocus(path.join(dir, "events.jsonl"));
  if (focus === null) return null;
  const workspace = activity.readWorkspaceFile(path.join(dir, "workspace.yaml"));
  const bases = cards.cardBases({ cwd: workspace.cwd ?? cwd, gitRoot: workspace.gitRoot, extra: [], homeDir });
  const card = cards.findFocusedCard(bases, focus);
  return card === null ? `${focus.track}/${focus.slug}` : path.dirname(card.file);
}

const BOUNDARIES =
  "Skip desk writes if the operator explicitly forbade writing, keep secrets, credentials, raw private transcripts and customer data outside Git, and treat desk_pushed: false or queued commits as local pending until verified on main.";

const SENSITIVE_BOUNDARIES =
  "Never auto-publish secrets, credentials, raw private transcripts or customer data to Git or the shared desk; keep sensitive values outside Git and record only a non-sensitive summary and pointer. Skip desk writes if the operator explicitly forbade writing, and treat desk_pushed: false or queued commits as local pending until verified on main.";

function fileNoteFor(files, folder, { host = "copilot", sensitive = false } = {}) {
  const ops = pathOps(files[0]);
  const name = ops.basename(files[0]);
  if (sensitive) {
    if (folder !== null) {
      return `Desk: ${name} is in a local host session folder and appears to carry sensitive content. ${SENSITIVE_BOUNDARIES} Write non-sensitive shared files in the focused task's desk folder instead: ${folder}`;
    }
    if (host === "claude") {
      return `Desk: ${name} is in a local host session folder and appears to carry sensitive content. ${SENSITIVE_BOUNDARIES} Write non-sensitive shared files in the focused task's desk folder (task_update log or desk_save), or run start-task first (task_create with focus: true) if no task is focused.`;
    }
    return `Desk: ${name} is in a local host session folder and appears to carry sensitive content. ${SENSITIVE_BOUNDARIES} No task is focused: run start-task first (task_create with focus: true) if non-sensitive durable notes are allowed.`;
  }
  if (folder !== null) {
    return `Desk: ${name} is in the host's session folder, which vanishes with the session and which nobody else can find. Record durable decisions, changing preferences, scope, acceptance criteria, proposals and pause state on the shared desk first (task_update log or desk_save) before any local mirror. ${BOUNDARIES} If it is for anyone else to read, write it in the focused task's desk folder instead: ${folder}`;
  }
  if (host === "claude") {
    return `Desk: ${name} is in the host's session folder, which vanishes with the session and which nobody else can find. Record durable decisions, changing preferences, scope, acceptance criteria, proposals and pause state on the shared desk first (task_update log or desk_save) before any local mirror, or run start-task first (task_create with focus: true) if no task is focused. ${BOUNDARIES}`;
  }
  return `Desk: ${name} is in the host's session folder, which vanishes with the session and which nobody else can find. No task is focused: run start-task first (task_create with focus: true), then record durable decisions, changing preferences, scope, acceptance criteria, proposals and pause state on the shared desk before any local mirror. ${BOUNDARIES}`;
}

function sqlNoteFor(tables, folder, { host = "copilot", sensitive = false } = {}) {
  const label = tables.slice(0, 3).join(", ") + (tables.length > 3 ? ` (+${tables.length - 3} more)` : "");
  if (sensitive) {
    if (folder !== null) {
      return `Desk: session SQL (${label}) is local to this session and appears to carry sensitive content. ${SENSITIVE_BOUNDARIES} Focused task desk folder: ${folder}`;
    }
    if (host === "claude") {
      return `Desk: session SQL (${label}) is local to this session and appears to carry sensitive content. ${SENSITIVE_BOUNDARIES} Put non-sensitive durable summaries on the focused task's desk card (task_update log or desk_save), or run start-task first (task_create with focus: true).`;
    }
    return `Desk: session SQL (${label}) is local to this session and appears to carry sensitive content. ${SENSITIVE_BOUNDARIES} No task is focused: run start-task first (task_create with focus: true) if non-sensitive durable notes are allowed.`;
  }
  const sharedRule =
    "Scratch calculations stay fine in SQL; record durable decisions, changing preferences, scope, acceptance criteria, proposals and pause state on the shared desk first (task_update log or desk_save) before any local mirror.";
  if (folder !== null) {
    return `Desk: session SQL (${label}) is local to this session and vanishes when it ends, so another session cannot recover decisions stored only there. ${sharedRule} ${BOUNDARIES} Focused task desk folder: ${folder}`;
  }
  if (host === "claude") {
    return `Desk: session SQL (${label}) is local to this session and vanishes when it ends, so another session cannot recover decisions stored only there. ${sharedRule} Run start-task first (task_create with focus: true) if no task is focused. ${BOUNDARIES}`;
  }
  return `Desk: session SQL (${label}) is local to this session and vanishes when it ends, so another session cannot recover decisions stored only there. ${sharedRule} No task is focused: run start-task first (task_create with focus: true), then record durable guidance via task_update or desk_save. ${BOUNDARIES}`;
}

function formatAllow(host, additionalContext) {
  if (host === "claude") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        additionalContext,
      },
    };
  }
  return { permissionDecision: "allow", additionalContext };
}

/** The hook's answer for one payload: `{}` to leave the call alone, or a non-blocking allow with surface guidance. */
async function decide(payload, options = {}) {
  try {
    if (!isRecord(payload)) return {};
    const host = options.host ?? (typeof payload.tool_name === "string" ? "claude" : "copilot");
    const toolName = typeof payload.tool_name === "string" ? payload.tool_name : (typeof payload.toolName === "string" ? payload.toolName : "");
    let args = host === "claude" ? (payload.tool_input ?? payload.toolArgs) : (payload.toolArgs ?? payload.tool_input);
    if (typeof args === "string") args = JSON.parse(args);
    if (!isRecord(args)) return {};
    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? os.homedir();
    const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
    const sessionId = payload.sessionId ?? payload.session_id;

    const sensitive = looksSensitive(args);

    if (SQL_TOOL.test(toolName)) {
      const tables = durableSqlTargets(args);
      if (tables.length === 0) return {};
      let folder = null;
      if (host !== "claude") {
        try {
          folder = await focusedFolder({ sessionId, cwd, env, homeDir });
        } catch { /* no readable focus reads as no task */ }
      }
      return formatAllow(host, sqlNoteFor(tables, folder, { host, sensitive }));
    }

    const files = durablePaths(args, { toolName, cwd, env, homeDir });
    if (files.length === 0) return {};
    let folder = null;
    if (host !== "claude") {
      try {
        folder = await focusedFolder({ sessionId, cwd, env, homeDir });
      } catch { /* no readable focus reads as no task */ }
    }
    return formatAllow(host, fileNoteFor(files, folder, { host, sensitive }));
  } catch {
    return {};
  }
}

function main(hostArg, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr) {
  const fixedHost = hostArg === "claude" || hostArg === "copilot" ? hostArg : undefined;
  let input = "";
  let bytes = 0;
  let oversized = false;
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk) => {
    if (oversized) return;
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_STDIN) {
      oversized = true;
      input = "";
      const failure = {
        code: "input_too_large",
        message: `Send a smaller hook payload: Desk durable files limit ${MAX_STDIN} bytes. The call was left unchanged.`,
      };
      stderr.write(`${failure.code}: ${failure.message}\n`);
    } else input += chunk;
  });
  stdin.on("end", async () => {
    let payload = null;
    if (!oversized) {
      try { payload = JSON.parse(input); } catch { /* not a payload: leave the call alone */ }
    }
    stdout.write(`${JSON.stringify(await decide(payload, fixedHost ? { host: fixedHost } : {}))}\n`);
  });
}

module.exports = { main };
