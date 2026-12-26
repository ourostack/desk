"use strict";

// Authoritative local sources for the turn-end gate:
//   1. Positive person verification for `blocked.on` from existing Desk and host identity sources
//      (Crew roster `_meta/desks.md`, local `gh` `hosts.yml`, and local Git `user.name`), with bounded fs reads and no subprocesses.
//   2. Verifiable GitHub condition identities (`github_pr`, `github_run`, `github_issue`) for `waiting.condition`,
//      extracted strictly from trusted tool results under the focused card (never free text or PR/issue bodies).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MAX_ROSTER_BYTES = 256 * 1024;
const MAX_HOSTS_BYTES = 64 * 1024;
const MAX_GITCONFIG_BYTES = 256 * 1024;
const MAX_CREW_DESKS = 16;

const NOT_A_PERSON = /^(?:me|myself|i|us|nobody|no one|none|n\/a|na|the user|user|agent|an agent|the agent|a session|session|ci|the system|system|tbd|unknown|someone|anyone)$/iu;
const BOT_SUFFIX = /\[bot\]$/iu;
const VALID_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const VALID_GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u;
const GIVEN_NAME_WORD = /^[\p{L}][\p{L}'-]{1,}$/u;
const REPO_NAME = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;
const DIGITS = /^\d+$/u;

const PR_CONDITION_RE = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)$/u;
const RUN_CONDITION_RE = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/actions\/runs\/(\d+)(?:\/job\/(\d+))?$/u;
const ISSUE_CONDITION_RE = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/issues\/(\d+)$/u;
const GH_API_RESOURCE = /^(?:https:\/\/api\.github\.com\/|\/?)repos\/([A-Za-z0-9_-]+\/[A-Za-z0-9._-]+)\/(pulls|issues|actions\/runs|actions\/jobs)\/([1-9]\d*)$/u;
const COPILOT_SHELL_END = /\r?\n<shellId: \d+ completed with exit code 0>$/u;
const REGISTRY_POINTER = /Canonical registry\s*(?:→|->)\s*`([^`]+)`/u;
const OBSERVABLE_CONDITION_TOOLS = new Set(["create_pull_request", "create_issue", "open_pr_session", "open_issue_session"]);
const GH_VALUE_FLAGS = new Set([
  "-R", "--repo", "--json", "-q", "--jq", "-t", "--template", "--state", "-s",
  "-L", "--limit", "-b", "--branch", "-B", "--base", "-H", "--head", "-a", "--author",
  "-A", "--assignee", "-l", "--label", "-m", "--milestone", "-S", "--search",
  "-w", "--workflow", "--event", "--user", "--status", "--job", "-i", "--interval",
  "--created", "--commit", "--app", "--hostname",
]);

const text = value => typeof value === "string";
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const hasText = value => text(value) && value.trim() !== "";

function envValue(env, name, platform = process.platform) {
  if (!plain(env)) return undefined;
  if (text(env[name]) || platform !== "win32") return env[name];
  const lower = name.toLowerCase();
  const key = Object.keys(env).find(candidate => candidate.toLowerCase() === lower);
  return key === undefined ? undefined : env[key];
}

function expandHome(value, homeDir) {
  if (!hasText(value)) return "";
  const trimmed = value.trim();
  if (trimmed === "~") return homeDir;
  return trimmed.startsWith("~/") || trimmed.startsWith("~\\") ? path.join(homeDir, trimmed.slice(2)) : trimmed;
}

function isDir(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function readSmallFile(file, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buffer = Buffer.alloc(stat.size);
    const bytesRead = fs.readSync(fd, buffer, 0, stat.size, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readPrefixFile(file, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const size = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(size);
    const bytesRead = fs.readSync(fd, buffer, 0, size, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function tableCells(trimmed) {
  return trimmed.replace(/^\|/u, "").replace(/\|$/u, "").split("|").map(cell => cell.trim());
}

function markdownTables(raw) {
  const tables = [];
  let current = null;
  for (const line of String(raw).split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      current = null;
      continue;
    }
    const cells = tableCells(trimmed);
    if (current === null) {
      current = { header: cells.map(cell => cell.toLowerCase()), rows: [] };
      tables.push(current);
      continue;
    }
    if (cells.every(cell => /^:?-+:?$/u.test(cell))) continue;
    current.rows.push(cells);
  }
  return tables;
}

function parseCrewRoster(raw) {
  const roster = markdownTables(raw).find(table => table.header.includes("alias") && table.header.includes("identity"));
  if (!roster) return null;
  const aliasAt = roster.header.indexOf("alias");
  const identityAt = roster.header.indexOf("identity");
  return roster.rows.map(cells => ({ alias: cells[aliasAt] ?? "", identity: cells[identityAt] ?? "" }));
}

function isDeskWorkspace(dir) {
  return hasText(dir) && isDir(path.join(dir, "_meta")) && (isDir(path.join(dir, "_archive")) || isDir(path.join(dir, "desks")));
}

function isCrewWorkspaceFolder(dir) {
  if (!hasText(dir) || !isDir(path.join(dir, "_meta")) || !isDir(path.join(dir, "desks"))) return false;
  if (isFile(path.join(dir, "_meta", "crew.json"))) return true;
  const raw = readSmallFile(path.join(dir, "_meta", "desks.md"), MAX_ROSTER_BYTES);
  return raw !== null && (parseCrewRoster(raw)?.some(row => row.alias !== "") === true);
}

function crewWorkspaceAbove(dir) {
  if (!hasText(dir)) return null;
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (isCrewWorkspaceFolder(current)) return current;
    if (fs.existsSync(path.join(current, ".git")) || path.dirname(current) === current) return null;
  }
}

function resolveDeskRootForGate({ cwd, env, deskRoot, platform, homeDir }) {
  if (hasText(deskRoot)) {
    const resolved = path.resolve(expandHome(deskRoot, homeDir));
    if (isDir(resolved)) return resolved;
  }
  const projectCandidates = [];
  if (hasText(cwd)) projectCandidates.push(cwd);
  const claudeDir = envValue(env, "CLAUDE_PROJECT_DIR", platform);
  if (hasText(claudeDir)) projectCandidates.push(claudeDir);
  for (const candidate of projectCandidates) {
    const resolved = path.resolve(expandHome(candidate, homeDir));
    const crew = crewWorkspaceAbove(resolved);
    if (crew !== null) return crew;
    if (isDeskWorkspace(resolved)) return resolved;
  }
  const activationPath = envValue(env, "DESK_ACTIVATION_CONFIG", platform)
    || (hasText(envValue(env, "CLAUDE_PLUGIN_DATA", platform))
      ? path.join(envValue(env, "CLAUDE_PLUGIN_DATA", platform), "desk.activation.json")
      : null);
  if (hasText(activationPath)) {
    const raw = readSmallFile(path.resolve(expandHome(activationPath, homeDir)), 64 * 1024);
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        if (hasText(parsed?.desk?.root)) {
          const resolved = path.resolve(expandHome(parsed.desk.root, homeDir));
          if (isDir(resolved)) return resolved;
        }
      } catch { /* unreadable activation config */ }
    }
  }
  const deskEnv = envValue(env, "DESK", platform);
  if (hasText(deskEnv)) {
    const resolved = path.resolve(expandHome(deskEnv, homeDir));
    if (isDir(resolved)) return resolved;
  }
  for (const fallback of ["desk", "worker-workspace"]) {
    const resolved = path.join(homeDir, fallback);
    if (isDeskWorkspace(resolved)) return resolved;
  }
  return null;
}

function cleanCell(cell) {
  return String(cell ?? "").replace(/\*\*|`/gu, "").trim();
}

function registeredCrewDeskRoots({ deskRoot, env, platform, homeDir }) {
  const files = [];
  const regEnv = envValue(env, "DESK_REGISTRY", platform);
  if (hasText(regEnv)) files.push(path.resolve(expandHome(regEnv, homeDir)));
  const pointer = readSmallFile(path.join(homeDir, ".config", "desk", "registry-path"), 8192);
  if (hasText(pointer)) files.push(path.resolve(expandHome(pointer.trim(), homeDir)));
  if (hasText(deskRoot)) {
    const own = path.join(deskRoot, "_meta", "desks.md");
    files.push(own);
    const ownRaw = readSmallFile(own, MAX_ROSTER_BYTES);
    const pointed = ownRaw === null ? null : REGISTRY_POINTER.exec(ownRaw);
    if (pointed) files.push(path.resolve(expandHome(pointed[1], homeDir)));
  }
  const roots = [];
  const seen = new Set();
  for (const file of files) {
    const raw = readSmallFile(file, MAX_ROSTER_BYTES);
    if (raw === null) continue;
    for (const table of markdownTables(raw)) {
      const pathAt = table.header.indexOf("local path");
      const repoAt = table.header.indexOf("repo");
      if (pathAt === -1 || repoAt === -1 || table.header[0] !== "crew") continue;
      for (const cells of table.rows) {
        const local = cleanCell(cells[pathAt]);
        if (!local) continue;
        const resolved = path.resolve(expandHome(local, homeDir));
        const key = resolved.toLowerCase();
        if (seen.has(key) || !isDir(resolved)) continue;
        seen.add(key);
        roots.push(resolved);
        if (roots.length >= MAX_CREW_DESKS) return roots;
      }
    }
  }
  return roots;
}

function ghConfigDir({ env, platform, homeDir }) {
  const explicit = envValue(env, "GH_CONFIG_DIR", platform);
  if (hasText(explicit)) return explicit;
  const xdg = envValue(env, "XDG_CONFIG_HOME", platform);
  if (hasText(xdg)) return path.join(xdg, "gh");
  const appdata = envValue(env, "APPDATA", platform);
  if (platform === "win32" && hasText(appdata)) return path.join(appdata, "GitHub CLI");
  return path.join(homeDir, ".config", "gh");
}

function yamlScalar(raw) {
  const value = raw.replace(/\s+#.*$/u, "").trim();
  const quoted = /^(["'])(.*)\1$/u.exec(value);
  return quoted ? quoted[2] : value;
}

function parseGhHostLogins(raw) {
  const logins = [];
  let active = null;
  let host = null;
  let hostIndent = null;
  let usersIndent = null;
  let userKeyIndent = null;
  for (const line of String(raw).split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const entry = /^([^:#]+):(?:\s+(.*))?$/u.exec(trimmed);
    if (entry === null) continue;
    const indent = line.length - line.trimStart().length;
    const key = yamlScalar(entry[1]);
    if (indent === 0) {
      host = key.toLowerCase();
      hostIndent = null;
      usersIndent = null;
      continue;
    }
    if (hostIndent === null) hostIndent = indent;
    if (indent <= hostIndent) {
      usersIndent = key === "users" ? indent : null;
      userKeyIndent = null;
      if (key === "user" && entry[2] !== undefined && yamlScalar(entry[2]) !== "") {
        logins.push(yamlScalar(entry[2]));
        if (host === "github.com") active = active ?? yamlScalar(entry[2]);
      }
      continue;
    }
    if (usersIndent === null) continue;
    userKeyIndent = userKeyIndent ?? indent;
    if (indent === userKeyIndent) logins.push(key);
  }
  return [...new Set(active === null ? logins : [active, ...logins])];
}

function gitConfigPathFor(dir) {
  if (!hasText(dir)) return null;
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    const dotGit = path.join(current, ".git");
    let info;
    try { info = fs.statSync(dotGit); } catch { info = null; }
    if (info !== null) {
      if (info.isDirectory()) return path.join(dotGit, "config");
      const raw = readSmallFile(dotGit, 16 * 1024);
      const pointer = raw === null ? null : /^gitdir:\s*(.+?)\s*$/mu.exec(raw);
      if (pointer === null) return null;
      const gitDir = path.resolve(current, pointer[1]);
      const common = readSmallFile(path.join(gitDir, "commondir"), 4096)?.trim();
      return path.join(common ? path.resolve(gitDir, common) : gitDir, "config");
    }
    if (path.dirname(current) === current) return null;
  }
}

function gitConfigValue(raw) {
  let out = "";
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\"") quoted = !quoted;
    else if (!quoted && (ch === "#" || ch === ";")) break;
    else if (ch === "\\") {
      i += 1;
      if (i === raw.length) return null;
      const next = raw[i];
      out += next === "n" ? "\n" : next === "t" ? "\t" : next === "b" ? "\b" : next;
    } else out += ch;
  }
  return quoted ? null : out.trim();
}

function parseGitUserName(raw) {
  let inUser = false;
  let userName = null;
  for (const line of String(raw).split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const section = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/u.exec(trimmed);
    if (section !== null) {
      inUser = section[1].toLowerCase() === "user" && section[2] === undefined;
      continue;
    }
    if (!inUser) continue;
    const m = /^name\s*=(.*)$/iu.exec(trimmed);
    if (m === null) continue;
    const value = gitConfigValue(m[1]);
    if (hasText(value)) userName = value;
  }
  return userName;
}

function normalizePersonName(value) {
  if (!text(value)) return "";
  return value.trim().replace(/^@/u, "").replace(/\s+/gu, " ").toLowerCase();
}

function isAcceptablePersonName(raw) {
  const normalized = normalizePersonName(raw);
  if (!normalized || BOT_SUFFIX.test(normalized) || NOT_A_PERSON.test(raw.trim()) || NOT_A_PERSON.test(normalized)) return false;
  return true;
}

function resolveAuthoritativePeople({ cwd = null, env = process.env, deskRoot = null, platform = process.platform } = {}) {
  const homeDir = envValue(env, "HOME", platform) || envValue(env, "USERPROFILE", platform) || os.homedir();
  const resolvedDesk = resolveDeskRootForGate({ cwd, env, deskRoot, platform, homeDir });
  const people = new Map();
  const add = (rawName, source) => {
    if (!isAcceptablePersonName(rawName)) return;
    const name = normalizePersonName(rawName);
    if (!people.has(name)) people.set(name, { name, canonical: rawName.trim().replace(/^@/u, ""), source });
  };

  // 1. Crew rosters: bound desk plus registered Crew desks on this machine.
  const crewRoots = [];
  if (resolvedDesk) crewRoots.push(resolvedDesk);
  for (const root of registeredCrewDeskRoots({ deskRoot: resolvedDesk, env, platform, homeDir })) {
    if (!crewRoots.some(existing => existing.toLowerCase() === root.toLowerCase())) crewRoots.push(root);
  }
  for (const root of crewRoots) {
    const raw = readSmallFile(path.join(root, "_meta", "desks.md"), MAX_ROSTER_BYTES);
    if (raw === null) continue;
    const rows = parseCrewRoster(raw);
    if (!rows) continue;
    for (const row of rows) {
      const alias = row.alias.trim();
      if (VALID_ALIAS.test(alias)) add(alias, "crew_roster");
      const identity = row.identity.trim().replace(/^@/u, "");
      if (VALID_GITHUB_LOGIN.test(identity)) add(identity, "crew_roster");
    }
  }

  // 2. Local gh CLI signed-in accounts (`hosts.yml`, bounded, no network).
  const hostsRaw = readPrefixFile(path.join(ghConfigDir({ env, platform, homeDir }), "hosts.yml"), MAX_HOSTS_BYTES);
  if (hostsRaw !== null) {
    for (const login of parseGhHostLogins(hostsRaw)) {
      if (VALID_GITHUB_LOGIN.test(login)) add(login, "gh_hosts");
    }
  }

  // 3. Local Git user.name (desk repo, cwd repo, and global gitconfig).
  const gitFiles = [];
  const addGitFile = file => {
    if (hasText(file) && !gitFiles.includes(file)) gitFiles.push(file);
  };
  if (resolvedDesk) addGitFile(gitConfigPathFor(resolvedDesk));
  if (hasText(cwd)) addGitFile(gitConfigPathFor(cwd));
  const globalConfig = envValue(env, "GIT_CONFIG_GLOBAL", platform);
  if (globalConfig !== undefined) {
    if (hasText(globalConfig)) addGitFile(path.resolve(expandHome(globalConfig, homeDir)));
  } else {
    const xdg = envValue(env, "XDG_CONFIG_HOME", platform);
    if (hasText(xdg)) addGitFile(path.join(xdg, "git", "config"));
    addGitFile(path.join(homeDir, ".gitconfig"));
  }
  for (const file of gitFiles) {
    const raw = readSmallFile(file, MAX_GITCONFIG_BYTES);
    if (raw === null) continue;
    const name = parseGitUserName(raw);
    if (!name || !isAcceptablePersonName(name)) continue;
    add(name, "git_user");
    const words = name.trim().split(/\s+/u);
    if (words.length >= 2 && GIVEN_NAME_WORD.test(words[0]) && isAcceptablePersonName(words[0])) {
      add(words[0], "git_user");
    }
  }

  return [...people.values()];
}

function matchVerifiedPerson(rawOn, people) {
  if (!Array.isArray(people) || people.length === 0) return null;
  const wanted = normalizePersonName(rawOn);
  if (!wanted) return null;
  for (const entry of people) {
    if (text(entry)) {
      if (isAcceptablePersonName(entry) && normalizePersonName(entry) === wanted) {
        return { canonical: entry.trim().replace(/^@/u, ""), source: "authoritative" };
      }
      continue;
    }
    if (plain(entry) && text(entry.name) && isAcceptablePersonName(entry.name) && normalizePersonName(entry.name) === wanted) {
      return { canonical: text(entry.canonical) ? entry.canonical : entry.name, source: text(entry.source) ? entry.source : "authoritative" };
    }
  }
  return null;
}

const SOURCE_LABELS = {
  crew_roster: "crew roster _meta/desks.md",
  gh_hosts: "gh hosts.yml",
  git_user: "git user.name",
};

function personSourceSummary(people) {
  if (!Array.isArray(people) || people.length === 0) return "";
  const seen = new Set();
  for (const entry of people) {
    const key = plain(entry) && text(entry.source) ? entry.source : "authoritative";
    seen.add(SOURCE_LABELS[key] ?? "authoritative people");
  }
  return [...seen].join(", ");
}

function parseConditionUrl(raw) {
  if (!text(raw)) return null;
  const trimmed = raw.trim();
  let m = PR_CONDITION_RE.exec(trimmed);
  if (m) {
    const repo = `${m[1]}/${m[2]}`.toLowerCase();
    const number = Number(m[3]);
    return { kind: "github_pr", id: `github_pr:${repo}#${number}`, repo, number, url: `https://github.com/${repo}/pull/${number}` };
  }
  m = RUN_CONDITION_RE.exec(trimmed);
  if (m) {
    const repo = `${m[1]}/${m[2]}`.toLowerCase();
    const runId = m[3];
    const jobId = m[4];
    if (jobId) {
      return { kind: "github_run", id: `github_run:${repo}#${runId}/${jobId}`, repo, run_id: runId, job_id: jobId, url: `https://github.com/${repo}/actions/runs/${runId}/job/${jobId}` };
    }
    return { kind: "github_run", id: `github_run:${repo}#${runId}`, repo, run_id: runId, url: `https://github.com/${repo}/actions/runs/${runId}` };
  }
  m = ISSUE_CONDITION_RE.exec(trimmed);
  if (m) {
    const repo = `${m[1]}/${m[2]}`.toLowerCase();
    const number = Number(m[3]);
    return { kind: "github_issue", id: `github_issue:${repo}#${number}`, repo, number, url: `https://github.com/${repo}/issues/${number}` };
  }
  return null;
}

function parseGhArgs(args) {
  let repo = null;
  let job = null;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-R" || arg === "--repo") {
      if (i + 1 < args.length && REPO_NAME.test(args[i + 1])) repo = args[i + 1].toLowerCase();
      i += 1;
      continue;
    }
    if (arg.startsWith("--repo=") || arg.startsWith("-R=")) {
      const val = arg.slice(arg.indexOf("=") + 1);
      if (REPO_NAME.test(val)) repo = val.toLowerCase();
      continue;
    }
    if (arg === "--job") {
      if (i + 1 < args.length && DIGITS.test(args[i + 1])) job = args[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith("--job=")) {
      const val = arg.slice("--job=".length);
      if (DIGITS.test(val)) job = val;
      continue;
    }
    if (GH_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    positional.push(arg);
  }
  return { repo, job, positional };
}

function tryJson(raw, copilotApiSuccess = false) {
  if (!text(raw) || raw.length > 512 * 1024) return null;
  if (copilotApiSuccess) raw = raw.replace(COPILOT_SHELL_END, "");
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

// Allow only GET and the GitHub host. Fields can imply POST and filters can synthesize identity fields.
function ghApiRead(words) {
  let endpoint = null, method = false, hostname = false;
  for (let i = 2; i < words.length; i++) {
    let arg = words[i];
    if (arg === "-X" || arg === "--method" || arg === "--hostname") arg += `=${words[++i]}`;
    if (!method && ["-XGET", "-X=GET", "--method=GET"].includes(arg)) method = true;
    else if (!hostname && arg === "--hostname=github.com") hostname = true;
    else if (!endpoint && text(arg)) {
      endpoint = GH_API_RESOURCE.exec(arg);
      if (!endpoint) return null;
    } else return null;
  }
  return endpoint;
}

function ghApiConditionUrl(words, raw, copilotSuccess) {
  const endpoint = ghApiRead(words);
  if (!endpoint) return null;
  const [, name, resource, id] = endpoint;
  const repo = name.toLowerCase();
  const [owner, project] = repo.split("/");
  if (project === "." || project === "..") return null;
  const item = tryJson(raw, copilotSuccess);
  if (!plain(item)) return null;
  const condition = parseConditionUrl(item.html_url);
  if (!condition || condition.repo !== repo || condition.url !== item.html_url.toLowerCase()) return null;

  const api = `https://api.github.com/repos/${repo}`;
  const matches = (value, expected) => value === undefined || (text(value) && value.toLowerCase() === expected);
  const matchesId = (value, expected) => value === undefined || value === expected || (Number.isSafeInteger(value) && String(value) === expected);
  const matchesRepo = value => value === undefined || (plain(value) && matches(value.full_name, repo)
    && matches(value.name, project) && (value.owner === undefined || (plain(value.owner) && matches(value.owner.login, owner)))
    && matches(value.url, api) && matches(value.html_url, `https://github.com/${repo}`));
  if (!matches(item.url, `${api}/${resource}/${id}`) || !matches(item.repository_url, api) || !matchesRepo(item.repository)) return null;

  if (resource === "pulls" || resource === "issues") {
    // The REST id is a database key. Only number identifies a PR or issue in its repository.
    if (condition.kind !== (resource === "pulls" ? "github_pr" : "github_issue")
      || !Number.isSafeInteger(condition.number) || String(condition.number) !== id || !matchesId(item.number, id)) return null;
    if (resource === "pulls" && (!matches(item.issue_url, `${api}/issues/${id}`)
      || (item.base !== undefined && (!plain(item.base) || !matchesRepo(item.base.repo))))) return null;
    if (resource === "issues" && item.pull_request !== undefined) return null;
  } else {
    const { run_id: runId, job_id: jobId } = condition;
    if (condition.kind !== "github_run" || !/^[1-9]\d*$/u.test(runId)
      || (resource === "actions/jobs" ? jobId !== id : jobId || runId !== id)
      || !matchesId(item.id, id) || !matchesId(item.run_id, runId) || !matchesId(item.job_id, jobId)
      || !matches(item.run_url, `${api}/actions/runs/${runId}`)) return null;
  }
  return condition.url;
}

// A single tool result may have millions of newlines. Don't turn it into an array.
function* outputLines(raw) {
  if (!text(raw)) return;
  for (const [row] of raw.matchAll(/[^\n]+/gu)) {
    const line = row.trim();
    if (line) yield line;
  }
}

function lastOutputLine(raw, skipOuro = false) {
  let last = null;
  for (const line of outputLines(raw)) if (!skipOuro || !line.startsWith("ouro-pr:")) last = line;
  return last;
}

// A recognized command can still lack a creation receipt. Keep that distinct from a wrapper.
function prCreationResult(words, raw, copilotSuccess) {
  if (words?.[0] !== "gh") return null;
  const ouro = words[1] === "ouro-pr" && (words[2] === undefined || words[2].startsWith("-"));
  if (!ouro && !(words[1] === "pr" && words[2] === "create")) return null;
  const source = ouro ? "gh ouro-pr" : "gh pr create";
  const result = { source, url: null, created: false };
  for (let i = ouro ? 2 : 3; i < words.length; i++) {
    if (["--title", "-t", "--body", "-b", "--body-file", "-F"].includes(words[i])) { i++; continue; }
    if (/^(?:--dry-run|--web|-w|--help|-h)(?:=|$)/u.test(words[i])) return result;
  }
  if (!text(raw)) return result;
  const output = copilotSuccess ? raw.replace(COPILOT_SHELL_END, "") : raw;
  if (/<shellId:/iu.test(output)) return result;
  const last = lastOutputLine(output, ouro);
  if (last && PR_CONDITION_RE.test(last)) {
    result.url = last;
    result.created = !/already exists/iu.test(output);
  }
  return result;
}

function observeShellConditions(words, raw, observe, copilotSuccess = false, creation = prCreationResult(words, raw, copilotSuccess)) {
  if (!Array.isArray(words) || words[0] !== "gh") return;
  const found = new Set();
  const emit = (parsed, source) => {
    if (found.has(parsed.id)) return;
    observe(parsed.id, source);
    found.add(parsed.id);
  };
  const add = (url, source, allowedKinds = null) => {
    const parsed = parseConditionUrl(url);
    if (!parsed) return;
    if (allowedKinds && !allowedKinds.has(parsed.kind)) return;
    emit(parsed, source);
    if (parsed.kind === "github_run" && parsed.job_id) {
      const parentUrl = `https://github.com/${parsed.repo}/actions/runs/${parsed.run_id}`;
      const parent = parseConditionUrl(parentUrl);
      if (parent) emit(parent, source);
    }
  };

  if (creation) {
    if (creation.url) add(creation.url, creation.source);
    return;
  }
  if (words.includes("--dry-run") || words.includes("--web") || words.includes("-w")) return;
  if (words[1] === "api") {
    const url = ghApiConditionUrl(words, raw, copilotSuccess);
    if (url) add(url, "gh api");
    return;
  }

  if (words[1] === "issue" && words[2] === "create") {
    const last = lastOutputLine(raw);
    if (last) add(last, "gh issue create", new Set(["github_issue"]));
    return;
  }

  const group = words[1];
  const sub = words[2];
  const args = words.slice(3);
  const { repo, job, positional } = parseGhArgs(args);

  if (group === "pr" && (sub === "checks" || sub === "view" || sub === "list" || sub === "status")) {
    const source = `gh pr ${sub}`;
    if (sub === "checks" || sub === "view") {
      for (const arg of positional) {
        if (PR_CONDITION_RE.test(arg)) add(arg, source, new Set(["github_pr"]));
        else if (repo && DIGITS.test(arg)) add(`https://github.com/${repo}/pull/${arg}`, source, new Set(["github_pr"]));
      }
    }
    const json = tryJson(raw);
    if (json !== null) {
      const visitPr = item => {
        if (!plain(item)) return;
        if (text(item.url)) add(item.url, source, new Set(["github_pr", "github_run"]));
        if (text(item.link)) add(item.link, source, new Set(["github_run"]));
        if (text(item.detailsUrl)) add(item.detailsUrl, source, new Set(["github_run"]));
        if (Array.isArray(item.statusCheckRollup)) {
          for (const check of item.statusCheckRollup) {
            if (plain(check) && text(check.detailsUrl)) add(check.detailsUrl, source, new Set(["github_run"]));
          }
        }
      };
      if (Array.isArray(json)) json.forEach(visitPr);
      else if (plain(json)) {
        visitPr(json);
        if (sub === "status") {
          for (const bucket of ["currentBranch", "createdBy", "needsReview"]) {
            const val = json[bucket];
            if (Array.isArray(val)) val.forEach(visitPr);
            else if (plain(val)) visitPr(val);
          }
        }
      }
    } else if (sub === "checks") {
      for (const line of outputLines(raw)) {
        const tail = line.slice(line.lastIndexOf("\t") + 1).trim();
        if (tail && RUN_CONDITION_RE.test(tail)) add(tail, source, new Set(["github_run"]));
      }
    }
    return;
  }

  if (group === "run" && (sub === "view" || sub === "list" || sub === "watch" || sub === "rerun")) {
    const source = `gh run ${sub}`;
    if (sub !== "list") {
      for (const arg of positional) {
        if (RUN_CONDITION_RE.test(arg)) add(arg, source, new Set(["github_run"]));
        else if (repo && DIGITS.test(arg)) {
          add(`https://github.com/${repo}/actions/runs/${arg}${job ? `/job/${job}` : ""}`, source, new Set(["github_run"]));
        }
      }
    }
    const json = tryJson(raw);
    if (json !== null) {
      const visitRun = item => {
        if (!plain(item)) return;
        if (text(item.url)) add(item.url, source, new Set(["github_run"]));
        if (Array.isArray(item.jobs)) {
          for (const j of item.jobs) {
            if (plain(j) && text(j.url)) add(j.url, source, new Set(["github_run"]));
          }
        }
      };
      if (Array.isArray(json)) json.forEach(visitRun);
      else if (plain(json)) visitRun(json);
    } else {
      for (const line of outputLines(raw)) {
        const m = /^View this run on GitHub:\s+(https:\/\/github\.com\/\S+)$/u.exec(line);
        if (m) add(m[1], source, new Set(["github_run"]));
      }
    }
    return;
  }

  if (group === "issue" && (sub === "view" || sub === "list")) {
    const source = `gh issue ${sub}`;
    if (sub === "view") {
      for (const arg of positional) {
        if (ISSUE_CONDITION_RE.test(arg)) add(arg, source, new Set(["github_issue"]));
        else if (repo && DIGITS.test(arg)) add(`https://github.com/${repo}/issues/${arg}`, source, new Set(["github_issue"]));
      }
    }
    const json = tryJson(raw);
    if (json !== null) {
      const visitIssue = item => {
        if (plain(item) && text(item.url)) add(item.url, source, new Set(["github_issue"]));
      };
      if (Array.isArray(json)) json.forEach(visitIssue);
      else if (plain(json)) visitIssue(json);
    }
  }
}

function observedConditionsFromTool(name, parsed) {
  if (!OBSERVABLE_CONDITION_TOOLS.has(name) || !plain(parsed)) return [];
  const found = [];
  for (const field of ["url", "html_url"]) {
    const condition = parseConditionUrl(parsed[field]);
    if (condition && !found.some(item => item.id === condition.id)) {
      found.push({ ...condition, source: name });
    }
  }
  return found;
}

function matchObservedCondition(parsed, conditions) {
  if (!parsed || !Array.isArray(conditions) || conditions.length === 0) return null;
  for (const entry of conditions) {
    if (text(entry)) {
      const c = parseConditionUrl(entry);
      if (c && c.id === parsed.id) return { ...c, source: "tool_result" };
      continue;
    }
    if (plain(entry) && entry.id === parsed.id) {
      return { ...parsed, source: text(entry.source) ? entry.source : "tool_result" };
    }
  }
  return null;
}

module.exports = {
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
};
