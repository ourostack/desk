"use strict";

// PreToolUse / PostToolUse git guard for Copilot CLI and Claude Code:
//   1. Refuses force pushes (`--force`, `-f`, `--force-with-lease`, `--force-if-includes`, `--mirror`, `+refspec`)
//      to any branch with an open PR — or whose open-PR status is unknown — unless the operator explicitly authorized
//      that exact `<owner>/<repo>:<branch>` (or `<host>/<owner>/<repo>:<branch>`) in `DESK_ALLOW_OPEN_PR_FORCE_PUSH`.
//      The refusal names `git rm --cached <path>` + a new commit + a normal push for removing a stray committed file.
//   2. Warns (without blocking, unstaging, or deleting anything) when `git add -A` / `git add --all` (including scoped
//      forms) introduces a symlink (mode `120000`) or a `node_modules` path component.
//   3. Refuses, in Claude Code only, a Bash command that declares a bash associative array (`declare -A`, `local -A`):
//      Claude Code's shell safety parser can't rule out rm in those expansions and stops the session on a false
//      "Dangerous rm operation not ruled out" prompt, even with bypass permissions on (six stalls, 2026-11-07 to 11-20).
//
// Plain CommonJS with Node built-ins only, so it starts quickly on macOS, Linux, and Windows.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MAX_STDIN = 262144;
const GIT_TIMEOUT_MS = 5000;
const GH_TIMEOUT_MS = 4000;
const MAX_INLINE_DEPTH = 4;
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const SHELL_TOOL = /(?:^|[^a-z_])(?:bash|powershell)$/iu;
const NODE_MODULES_RE = /(?:^|\/)node_modules(?:\/|$)/u;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const PWSH_SHELLS = new Set(["pwsh", "powershell", "powershell.exe", "pwsh.exe"]);
const CD_COMMANDS = new Set(["cd", "pushd", "chdir", "set-location", "sl"]);
const READONLY_GIT_SUBS = new Set(["status", "diff", "log", "branch", "rev-parse", "show", "ls-files", "remote", "config"]);
const GIT_GLOBAL_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const PUSH_VALUE_OPTS = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"]);
const ADD_VALUE_OPTS = new Set(["--chmod", "--pathspec-from-file"]);
const FORCE_PUSH_FIRST_SENTENCE = "Run git rm --cached <path>, commit the removal, and run a normal git push instead of force-pushing.";

const ASSOC_ARRAY_RE = /(?:^|[\s;&|(`{])(?:declare|typeset|local)\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*A[A-Za-z]*(?=\s|$)/u;
const ASSOC_ARRAY_DENIAL =
  'Keep seen keys in a file (grep -qxF "$k" seen || echo "$k" >> seen) instead of declare -A. ' +
  "Claude Code's shell safety parser can't rule out rm in bash associative arrays, so it stops this session on a false " +
  '"Dangerous rm operation not ruled out" prompt, even with bypass permissions on. Use a seen-file, jq or a python3 script.';

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function baseCommandName(raw) {
  const cleaned = String(raw ?? "").replace(/^["']|["']$/gu, "");
  const parts = cleaned.split(/[\\/]/u);
  return (parts[parts.length - 1] || "").toLowerCase();
}

function isGitBinary(token) {
  if (!token || token.dynamic) return false;
  const base = baseCommandName(token.value);
  return base === "git" || base === "git.exe";
}

/**
 * Splits a shell command string into sequential statements (`&&`, `||`, `;`, `|`, `|&`, `&`, newlines),
 * extracting nested `$(...)`, backtick substitutions, and `( ... )` subshells without executing anything.
 */
function tokenizeStatements(input, { isPowerShell = false } = {}) {
  const statements = [];
  const nestedScripts = [];
  let current = [];
  let token = "";
  let inToken = false;
  let tokenDynamic = false;
  let quote = null;

  const pushToken = () => {
    if (!inToken) return;
    current.push({ value: token, dynamic: tokenDynamic });
    token = "";
    inToken = false;
    tokenDynamic = false;
  };

  const pushStatement = (separator = null) => {
    pushToken();
    if (current.length > 0) {
      statements.push({ tokens: current, separator });
      current = [];
    }
  };

  const len = input.length;
  for (let i = 0; i < len; i += 1) {
    const ch = input[i];
    const next = i + 1 < len ? input[i + 1] : "";

    if (quote === "'") {
      if (ch === "'") {
        if (isPowerShell && next === "'") {
          token += "'";
          i += 1;
        } else {
          quote = null;
        }
      } else {
        token += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (!isPowerShell && ch === "\\" && (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n")) {
        if (next !== "\n") token += next;
        i += 1;
        continue;
      }
      if (isPowerShell && ch === "`" && next !== "") {
        token += next;
        i += 1;
        continue;
      }
      if (ch === "$" && next === "(") {
        const end = findMatchingParen(input, i + 1, isPowerShell);
        if (end !== -1) {
          nestedScripts.push(input.slice(i + 2, end));
          token += input.slice(i, end + 1);
          tokenDynamic = true;
          i = end;
          continue;
        }
      }
      if (!isPowerShell && ch === "`") {
        const end = findMatchingBacktick(input, i);
        if (end !== -1) {
          nestedScripts.push(input.slice(i + 1, end));
          token += input.slice(i, end + 1);
          tokenDynamic = true;
          i = end;
          continue;
        }
      }
      if (ch === "$" && /[A-Za-z_{?]/u.test(next)) tokenDynamic = true;
      token += ch;
      continue;
    }

    // Outside quotes
    if (ch === "#" && !inToken) {
      while (i < len && input[i] !== "\n") i += 1;
      pushStatement("\n");
      continue;
    }

    if (ch === "\n" || ch === "\r") {
      pushStatement("\n");
      continue;
    }

    if (ch === " " || ch === "\t") {
      pushToken();
      continue;
    }

    if (ch === ";" ) {
      pushStatement(";");
      continue;
    }

    if (ch === "&") {
      if (next === "&") {
        pushStatement("&&");
        i += 1;
        continue;
      }
      // PowerShell call operator `& git ...` appears at the start of a statement with no preceding tokens.
      if (isPowerShell && !inToken && current.length === 0) {
        current.push({ value: "&", dynamic: false });
        continue;
      }
      pushStatement("&");
      continue;
    }

    if (ch === "|") {
      if (next === "|") {
        pushStatement("||");
        i += 1;
      } else if (next === "&") {
        pushStatement("|&");
        i += 1;
      } else {
        pushStatement("|");
      }
      continue;
    }

    if (ch === "(" && !inToken && current.length === 0) {
      const end = findMatchingParen(input, i, isPowerShell);
      if (end !== -1) {
        nestedScripts.push(input.slice(i + 1, end));
        i = end;
        continue;
      }
    }

    if ((ch === "{" || ch === "}") && !inToken) {
      pushStatement(ch);
      continue;
    }

    if (ch === "'" || ch === '"') {
      inToken = true;
      quote = ch;
      continue;
    }

    if (ch === "$" && next === "(") {
      const end = findMatchingParen(input, i + 1, isPowerShell);
      if (end !== -1) {
        inToken = true;
        tokenDynamic = true;
        nestedScripts.push(input.slice(i + 2, end));
        token += input.slice(i, end + 1);
        i = end;
        continue;
      }
    }

    if (!isPowerShell && ch === "`") {
      const end = findMatchingBacktick(input, i);
      if (end !== -1) {
        inToken = true;
        tokenDynamic = true;
        nestedScripts.push(input.slice(i + 1, end));
        token += input.slice(i, end + 1);
        i = end;
        continue;
      }
    }

    if (!isPowerShell && ch === "\\" && next !== "") {
      inToken = true;
      if (next !== "\n") token += next;
      i += 1;
      continue;
    }

    if (isPowerShell && ch === "`" && next !== "") {
      inToken = true;
      token += next;
      i += 1;
      continue;
    }

    if (ch === "$" && /[A-Za-z_{?]/u.test(next)) tokenDynamic = true;
    inToken = true;
    token += ch;
  }

  pushStatement(null);
  return { statements, nestedScripts };
}

function findMatchingParen(input, openIndex, isPowerShell) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < input.length; i += 1) {
    const ch = input[i];
    const next = i + 1 < input.length ? input[i + 1] : "";
    if (quote === "'") {
      if (ch === "'") {
        if (isPowerShell && next === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (!isPowerShell && ch === "\\" && next !== "") { i += 1; continue; }
      if (isPowerShell && ch === "`" && next !== "") { i += 1; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (!isPowerShell && ch === "\\" && next !== "") { i += 1; continue; }
    if (isPowerShell && ch === "`" && next !== "") { i += 1; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingBacktick(input, openIndex) {
  for (let i = openIndex + 1; i < input.length; i += 1) {
    if (input[i] === "\\" && i + 1 < input.length) { i += 1; continue; }
    if (input[i] === "`") return i;
  }
  return -1;
}

function resolveDir(baseDir, rawTarget, homeDir) {
  if (rawTarget === "~") return homeDir;
  if (rawTarget.startsWith("~/") || rawTarget.startsWith("~\\")) return path.join(homeDir, rawTarget.slice(2));
  return path.resolve(baseDir, rawTarget);
}

/** Strips leading shell wrappers (`FOO=1`, `env`, `command`, `exec`, `time`, `nohup`, `nice`, `timeout`, `&`). */
function unwrapPrefixes(tokens, cwdState, homeDir) {
  let idx = 0;
  let localCwd = cwdState.cwd;
  let localUnknown = cwdState.unknown;

  while (idx < tokens.length) {
    const t = tokens[idx];
    if (!t) break;
    const v = t.value;
    if (ENV_ASSIGN_RE.test(v)) {
      idx += 1;
      continue;
    }
    if (v === "&" || v === "command" || v === "exec" || v === "time" || v === "nohup") {
      idx += 1;
      while (idx < tokens.length && tokens[idx].value.startsWith("-") && tokens[idx].value !== "--") {
        if ((v === "exec" && tokens[idx].value === "-a")) idx += 2;
        else idx += 1;
      }
      if (idx < tokens.length && tokens[idx].value === "--") idx += 1;
      continue;
    }
    if (v === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const arg = tokens[idx].value;
        if (arg === "--") { idx += 1; break; }
        if (ENV_ASSIGN_RE.test(arg)) { idx += 1; continue; }
        if (arg === "-u" || arg === "--unset" || arg === "-S" || arg === "--split-string") { idx += 2; continue; }
        if (arg === "-C" || arg === "--chdir") {
          const target = tokens[idx + 1];
          if (!target || target.dynamic) localUnknown = true;
          else localCwd = resolveDir(localCwd, target.value, homeDir);
          idx += 2;
          continue;
        }
        if (arg.startsWith("--chdir=")) {
          const val = arg.slice("--chdir=".length);
          if (tokens[idx].dynamic) localUnknown = true;
          else localCwd = resolveDir(localCwd, val, homeDir);
          idx += 1;
          continue;
        }
        if (arg.startsWith("-")) { idx += 1; continue; }
        break;
      }
      continue;
    }
    if (v === "nice") {
      idx += 1;
      if (idx < tokens.length && tokens[idx].value === "-n") idx += 2;
      continue;
    }
    if (v === "timeout") {
      idx += 1;
      while (idx < tokens.length && tokens[idx].value.startsWith("-")) {
        const arg = tokens[idx].value;
        if (arg === "-s" || arg === "--signal" || arg === "-k" || arg === "--kill-after") idx += 2;
        else idx += 1;
      }
      idx += 1; // duration argument
      continue;
    }
    break;
  }

  return { tokens: tokens.slice(idx), cwd: localCwd, cwdUnknown: localUnknown };
}

/** Parses `git` global options before the subcommand, returning `{ subcommand, subArgs, cwd, cwdUnknown, gitDir, workTree, aliases }`. */
function parseGitInvocation(tokens, baseCwd, baseUnknown, homeDir) {
  let cwd = baseCwd;
  let cwdUnknown = baseUnknown;
  let gitDir = null;
  let workTree = null;
  const aliases = Object.create(null);
  let i = 1;

  while (i < tokens.length) {
    const t = tokens[i];
    const v = t.value;
    if (v === "--") {
      i += 1;
      break;
    }
    if (!v.startsWith("-") || v === "-") break;

    if (v === "-C") {
      const next = tokens[i + 1];
      if (!next || next.dynamic) cwdUnknown = true;
      else cwd = resolveDir(cwd, next.value, homeDir);
      i += 2;
      continue;
    }
    if (v.startsWith("-C") && v.length > 2) {
      if (t.dynamic) cwdUnknown = true;
      else cwd = resolveDir(cwd, v.slice(2), homeDir);
      i += 1;
      continue;
    }
    if (v === "-c") {
      recordInlineConfig(tokens[i + 1]?.value, aliases);
      i += 2;
      continue;
    }
    if (v.startsWith("-c") && v.length > 2) {
      recordInlineConfig(v.slice(2), aliases);
      i += 1;
      continue;
    }
    if (v === "--git-dir") {
      const next = tokens[i + 1];
      if (!next || next.dynamic) cwdUnknown = true;
      else gitDir = resolveDir(cwd, next.value, homeDir);
      i += 2;
      continue;
    }
    if (v.startsWith("--git-dir=")) {
      if (t.dynamic) cwdUnknown = true;
      else gitDir = resolveDir(cwd, v.slice("--git-dir=".length), homeDir);
      i += 1;
      continue;
    }
    if (v === "--work-tree") {
      const next = tokens[i + 1];
      if (!next || next.dynamic) cwdUnknown = true;
      else workTree = resolveDir(cwd, next.value, homeDir);
      i += 2;
      continue;
    }
    if (v.startsWith("--work-tree=")) {
      if (t.dynamic) cwdUnknown = true;
      else workTree = resolveDir(cwd, v.slice("--work-tree=".length), homeDir);
      i += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_OPTS.has(v)) {
      i += 2;
      continue;
    }
    i += 1;
  }

  const subToken = tokens[i];
  if (!subToken) return null;
  let subcommand = subToken.value;
  let subArgs = tokens.slice(i + 1);

  const lower = subcommand.toLowerCase();
  if (!subToken.dynamic && typeof aliases[lower] === "string") {
    const expanded = tokenizeStatements(aliases[lower], { isPowerShell: false }).statements[0]?.tokens ?? [];
    if (expanded.length > 0) {
      subcommand = expanded[0].value;
      subArgs = [...expanded.slice(1), ...subArgs];
    }
  }

  return {
    subcommand: subcommand.toLowerCase(),
    subcommandDynamic: subToken.dynamic,
    subArgs,
    cwd,
    cwdUnknown,
    gitDir,
    workTree,
  };
}

function recordInlineConfig(raw, aliases) {
  if (typeof raw !== "string") return;
  const eq = raw.indexOf("=");
  if (eq <= 0) return;
  const key = raw.slice(0, eq).trim().toLowerCase();
  if (key.startsWith("alias.")) {
    aliases[key.slice("alias.".length)] = raw.slice(eq + 1).trim();
  }
}

/** Extracts inline shell commands from `bash -c "..."`, `sh -lc '...'`, `pwsh -Command "..."`. */
function extractInlineShellScript(tokens) {
  const name = baseCommandName(tokens[0]?.value);
  if (POSIX_SHELLS.has(name)) {
    for (let i = 1; i < tokens.length; i += 1) {
      const v = tokens[i].value;
      if (v === "--") break;
      if (!v.startsWith("-")) break;
      if (v === "-c" || (/^-[A-Za-z]*c$/u.test(v) && !v.startsWith("--"))) {
        if (tokens[i + 1] && !tokens[i + 1].dynamic) {
          return { script: tokens[i + 1].value, isPowerShell: false };
        }
        return null;
      }
      if (v === "-o" || v === "+o") i += 1;
    }
    return null;
  }
  if (PWSH_SHELLS.has(name)) {
    for (let i = 1; i < tokens.length; i += 1) {
      const lower = tokens[i].value.toLowerCase();
      if (lower === "-command" || lower === "-c") {
        const rest = tokens.slice(i + 1);
        if (rest.length > 0 && rest.every((t) => !t.dynamic)) {
          return { script: rest.map((t) => t.value).join(" "), isPowerShell: true };
        }
        return null;
      }
    }
  }
  return null;
}

/** Extracts all `git` invocations from a shell command string, tracking effective directory and preceding commands. */
function extractGitInvocations(command, { isPowerShell = false, initialCwd = process.cwd(), homeDir = os.homedir(), depth = 0, preceded = false } = {}) {
  const invocations = [];
  if (depth > MAX_INLINE_DEPTH || typeof command !== "string" || command.trim() === "") return invocations;

  const { statements, nestedScripts } = tokenizeStatements(command, { isPowerShell });
  const cwdState = { cwd: initialCwd, unknown: false };
  let sawMutatingCommand = preceded;

  for (const stmt of statements) {
    const unwrapped = unwrapPrefixes(stmt.tokens, cwdState, homeDir);
    const tokens = unwrapped.tokens;
    if (tokens.length === 0) continue;

    const cmdName = baseCommandName(tokens[0].value);
    if (CD_COMMANDS.has(cmdName)) {
      let targetIdx = 1;
      while (targetIdx < tokens.length && tokens[targetIdx].value.startsWith("-") && tokens[targetIdx].value !== "-") {
        targetIdx += 1;
      }
      const target = tokens[targetIdx];
      if (!target) {
        cwdState.cwd = homeDir;
        cwdState.unknown = false;
      } else if (target.dynamic || target.value === "-") {
        cwdState.unknown = true;
      } else {
        cwdState.cwd = resolveDir(cwdState.cwd, target.value, homeDir);
      }
      continue;
    }

    const inline = extractInlineShellScript(tokens);
    if (inline) {
      const inner = extractGitInvocations(inline.script, {
        isPowerShell: inline.isPowerShell,
        initialCwd: unwrapped.cwd,
        homeDir,
        depth: depth + 1,
        preceded: sawMutatingCommand,
      });
      if (unwrapped.cwdUnknown) {
        for (const item of inner) item.cwdUnknown = true;
      }
      invocations.push(...inner);
      sawMutatingCommand = true;
      continue;
    }

    if (isGitBinary(tokens[0])) {
      const parsed = parseGitInvocation(tokens, unwrapped.cwd, unwrapped.cwdUnknown, homeDir);
      if (parsed) {
        invocations.push({
          ...parsed,
          precededByOtherCommand: sawMutatingCommand,
        });
        if (!READONLY_GIT_SUBS.has(parsed.subcommand)) {
          sawMutatingCommand = true;
        }
      }
      continue;
    }

    sawMutatingCommand = true;
  }

  for (const nested of nestedScripts) {
    const inner = extractGitInvocations(nested, {
      isPowerShell,
      initialCwd: cwdState.cwd,
      homeDir,
      depth: depth + 1,
      preceded: true,
    });
    if (cwdState.unknown) {
      for (const item of inner) item.cwdUnknown = true;
    }
    invocations.push(...inner);
  }

  return invocations;
}

/**
 * Parses `git push` arguments for every force-push spelling:
 * `--force`, `-f` (and bundled short flags like `-uf`/`-fu`), `--force-with-lease[=...]`,
 * `--force-if-includes`, `--mirror`, and `+refspec` positional arguments (including after `--`).
 */
function parsePushArgs(subArgs) {
  let forceFlag = false;
  let forceWithLease = false;
  let forceIfIncludes = false;
  let mirrorFlag = false;
  let allFlag = false;
  let branchesFlag = false;
  let explicitRepo = null;
  let explicitRepoDynamic = false;
  let remotePositional = null;
  let remotePositionalDynamic = false;
  const refspecs = [];
  const forcedRefspecs = [];
  const leaseRefs = [];
  let afterDoubleDash = false;

  for (let i = 0; i < subArgs.length; i += 1) {
    const t = subArgs[i];
    const v = t.value;

    if (!afterDoubleDash) {
      if (v === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (v === "--force") { forceFlag = true; continue; }
      if (v === "--no-force") { forceFlag = false; continue; }
      if (v === "--force-with-lease") { forceWithLease = true; continue; }
      if (v.startsWith("--force-with-lease=")) {
        forceWithLease = true;
        const spec = v.slice("--force-with-lease=".length);
        const refPart = spec.split(":")[0];
        if (refPart) leaseRefs.push({ value: refPart, dynamic: t.dynamic });
        continue;
      }
      if (v === "--no-force-with-lease") { forceWithLease = false; continue; }
      if (v === "--force-if-includes") { forceIfIncludes = true; continue; }
      if (v === "--no-force-if-includes") { forceIfIncludes = false; continue; }
      if (v === "--mirror") { mirrorFlag = true; continue; }
      if (v === "--all") { allFlag = true; continue; }
      if (v === "--branches") { branchesFlag = true; continue; }
      if (v === "--repo") {
        const next = subArgs[i + 1];
        explicitRepo = next?.value ?? "";
        explicitRepoDynamic = Boolean(next?.dynamic);
        i += 1;
        continue;
      }
      if (v.startsWith("--repo=")) {
        explicitRepo = v.slice("--repo=".length);
        explicitRepoDynamic = t.dynamic;
        continue;
      }
      if (PUSH_VALUE_OPTS.has(v)) {
        i += 1;
        continue;
      }
      if (v.startsWith("--")) continue;
      if (v.startsWith("-") && v.length > 1) {
        // Short flag or bundled short flags (e.g. `-f`, `-uf`, `-fu`, `-fv`). Stop at `o` because `-o<val>` takes a value.
        for (let j = 1; j < v.length; j += 1) {
          const flag = v[j];
          if (flag === "o") break;
          if (flag === "f") forceFlag = true;
        }
        continue;
      }
    }

    if (explicitRepo === null && remotePositional === null) {
      remotePositional = v;
      remotePositionalDynamic = t.dynamic;
    } else {
      refspecs.push(t);
      if (v.startsWith("+")) forcedRefspecs.push(t);
    }
  }

  const globalForce = forceFlag || forceWithLease || forceIfIncludes || mirrorFlag;
  const isForcePush = globalForce || forcedRefspecs.length > 0;
  return {
    isForcePush,
    globalForce,
    forceFlag,
    forceWithLease,
    forceIfIncludes,
    mirrorFlag,
    allFlag,
    branchesFlag,
    remoteArg: explicitRepo !== null ? explicitRepo : remotePositional,
    remoteDynamic: explicitRepo !== null ? explicitRepoDynamic : remotePositionalDynamic,
    refspecs,
    forcedRefspecs,
    leaseRefs,
  };
}

/** Parses a GitHub or GitHub Enterprise remote URL into `{ host, owner, repo, nwo, repoArg }`, or null. */
function parseGitHubRemote(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") return null;
  const trimmed = rawUrl.trim();
  let host = "";
  let rest = "";

  const protoMatch = /^(?:https?|ssh|git):\/\/(?:[^/@]+@)?([^/:]+)(?::\d+)?\/(.+)$/iu.exec(trimmed);
  if (protoMatch) {
    host = protoMatch[1].toLowerCase();
    rest = protoMatch[2];
  } else {
    const scpMatch = /^(?:[^/@]+@)?([^/:]+):(.+)$/iu.exec(trimmed);
    if (!scpMatch) return null;
    host = scpMatch[1].toLowerCase();
    rest = scpMatch[2];
  }

  if (host === "ssh.github.com") host = "github.com";
  if (host !== "github.com" && !host.endsWith(".ghe.com")) return null;

  const cleanPath = rest.split(/[?#]/u)[0].replace(/^\/+/u, "").replace(/\/+$/u, "");
  const segments = cleanPath.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/iu, "");
  if (!owner || !repo || !/^[A-Za-z0-9._-]+$/u.test(owner) || !/^[A-Za-z0-9._-]+$/u.test(repo)) return null;
  const nwo = `${owner}/${repo}`;
  const repoArg = host === "github.com" ? nwo : `${host}/${nwo}`;
  return { host, owner, repo, nwo, repoArg };
}

function defaultSpawnGit(args, options) {
  return spawnSync("git", args, { ...options, windowsHide: true });
}

function defaultSpawnGh(args, options) {
  return spawnSync("gh", args, { ...options, windowsHide: true });
}

function runGit(inv, extraArgs, { spawnGit, env }) {
  const cleanEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  const prefix = [];
  if (inv.gitDir) prefix.push("--git-dir", inv.gitDir);
  if (inv.workTree) prefix.push("--work-tree", inv.workTree);
  if (!inv.gitDir && inv.cwd) prefix.push("-C", inv.cwd);
  return spawnGit([...prefix, ...extraArgs], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
    env: cleanEnv,
  });
}

function gitText(inv, extraArgs, ctx) {
  const result = runGit(inv, extraArgs, ctx);
  if (!result || result.error || result.status !== 0) return null;
  const text = String(result.stdout ?? "").trim();
  return text === "" ? null : text;
}

function resolveHeadPushBranch(inv, curBranch, ctx) {
  if (!curBranch) return null;
  const pushDefault = (gitText(inv, ["config", "--get", "push.default"], ctx) || "simple").toLowerCase();
  if (pushDefault === "upstream" || pushDefault === "tracking") {
    const merge = gitText(inv, ["config", "--get", `branch.${curBranch}.merge`], ctx);
    if (merge) return merge.replace(/^refs\/heads\//u, "");
  }
  return curBranch;
}

/**
 * Resolves the destination repository and every destination branch targeted by a force push.
 * Any unresolvable directory, remote, or branch yields an `unknown` target so the guard fails closed.
 */
function resolvePushTargets(inv, parsed, ctx) {
  if (inv.cwdUnknown) {
    return { repo: null, targets: [{ unknown: true, detail: "target repository path could not be resolved statically" }] };
  }
  if (parsed.remoteDynamic) {
    return { repo: null, targets: [{ unknown: true, detail: "target remote depends on a runtime shell variable" }] };
  }

  let curBranchLoaded = false;
  let curBranchValue = null;
  const getCurBranch = () => {
    if (!curBranchLoaded) {
      curBranchLoaded = true;
      curBranchValue = gitText(inv, ["symbolic-ref", "-q", "--short", "HEAD"], ctx);
    }
    return curBranchValue;
  };

  let remoteName = parsed.remoteArg;
  if (!remoteName) {
    const curBranch = getCurBranch();
    remoteName =
      (curBranch && gitText(inv, ["config", "--get", `branch.${curBranch}.pushRemote`], ctx)) ||
      gitText(inv, ["config", "--get", "remote.pushDefault"], ctx) ||
      (curBranch && gitText(inv, ["config", "--get", `branch.${curBranch}.remote`], ctx)) ||
      "origin";
  }

  let remoteUrl = null;
  if (/^(?:https?|ssh|git):\/\/|^[^/\s@]+@[^:\s]+:/iu.test(remoteName)) {
    remoteUrl = remoteName;
  } else {
    remoteUrl = gitText(inv, ["remote", "get-url", "--push", remoteName], ctx) ||
      gitText(inv, ["remote", "get-url", remoteName], ctx);
  }

  const repo = parseGitHubRemote(remoteUrl);
  if (!repo) {
    return {
      repo: null,
      targets: [{
        unknown: true,
        detail: remoteUrl
          ? `destination remote ${remoteName} does not resolve to a supported GitHub repository for PR lookup`
          : `destination remote ${remoteName} URL could not be resolved`,
      }],
    };
  }

  const targets = [];
  const seen = new Set();
  const addBranch = (branch) => {
    if (!branch) {
      targets.push({ unknown: true, detail: "destination branch could not be determined" });
      return;
    }
    if (seen.has(branch)) return;
    seen.add(branch);
    targets.push({ unknown: false, branch });
  };

  const specsToCheck = parsed.globalForce ? parsed.refspecs : parsed.forcedRefspecs;

  if (specsToCheck.length > 0) {
    for (const specToken of specsToCheck) {
      if (specToken.dynamic) {
        targets.push({ unknown: true, detail: "destination refspec depends on a runtime shell variable" });
        continue;
      }
      const raw = specToken.value.startsWith("+") ? specToken.value.slice(1) : specToken.value;
      const colon = raw.indexOf(":");
      if (colon !== -1) {
        const dst = raw.slice(colon + 1);
        if (!dst) {
          targets.push({ unknown: true, detail: `refspec ${specToken.value} has an empty destination ref` });
        } else if (dst === "HEAD") {
          addBranch(resolveHeadPushBranch(inv, getCurBranch(), ctx));
        } else if (dst.startsWith("refs/tags/")) {
          // Tags do not host pull requests.
        } else if (dst.startsWith("refs/heads/")) {
          addBranch(dst.slice("refs/heads/".length));
        } else if (dst.startsWith("refs/")) {
          targets.push({ unknown: true, detail: `destination ref ${dst} is outside refs/heads/` });
        } else {
          addBranch(dst);
        }
      } else if (raw === "HEAD") {
        addBranch(resolveHeadPushBranch(inv, getCurBranch(), ctx));
      } else if (raw.startsWith("refs/tags/")) {
        // Tags do not host pull requests.
      } else if (raw.startsWith("refs/heads/")) {
        addBranch(raw.slice("refs/heads/".length));
      } else if (raw.startsWith("refs/")) {
        targets.push({ unknown: true, detail: `destination ref ${raw} is outside refs/heads/` });
      } else {
        addBranch(raw);
      }
    }
  } else if (parsed.allFlag || parsed.branchesFlag || parsed.mirrorFlag) {
    const branchList = gitText(inv, ["for-each-ref", "--format=%(refname:short)", "refs/heads"], ctx);
    if (!branchList) {
      targets.push({ unknown: true, detail: "local branches for --all/--branches/--mirror push could not be listed" });
    } else {
      for (const branch of branchList.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)) {
        addBranch(branch);
      }
    }
  } else {
    addBranch(resolveHeadPushBranch(inv, getCurBranch(), ctx));
  }

  for (const lease of parsed.leaseRefs) {
    if (lease.dynamic) {
      targets.push({ unknown: true, detail: "--force-with-lease target depends on a runtime shell variable" });
    } else {
      const normalized = lease.value.replace(/^refs\/heads\//u, "");
      if (normalized && !normalized.startsWith("refs/")) addBranch(normalized);
    }
  }

  return { repo, targets };
}

/**
 * Parses `DESK_ALLOW_OPEN_PR_FORCE_PUSH` entries.
 * Only exact `<owner>/<repo>:<branch>[#<pr>]` or `<host>/<owner>/<repo>:<branch>[#<pr>]` entries are accepted;
 * wildcards and blanket booleans are ignored.
 */
function parseAllowEntries(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  const entries = [];
  for (const item of raw.split(/[\s,]+/u).map((s) => s.trim()).filter(Boolean)) {
    if (item.includes("*")) continue;
    const colon = item.indexOf(":");
    if (colon <= 0 || colon === item.length - 1) continue;
    const repoPart = item.slice(0, colon);
    const branchAndPr = item.slice(colon + 1);
    const segments = repoPart.split("/");
    let host = "github.com";
    let owner = "";
    let repo = "";
    if (segments.length === 2) {
      [owner, repo] = segments;
    } else if (segments.length === 3) {
      [host, owner, repo] = segments;
    } else {
      continue;
    }
    host = host.toLowerCase();
    owner = owner.toLowerCase();
    repo = repo.replace(/\.git$/iu, "").toLowerCase();
    if (!host || !owner || !repo) continue;

    let branch = branchAndPr;
    let prNumber = null;
    const hash = branchAndPr.lastIndexOf("#");
    if (hash > 0 && /^\d+$/u.test(branchAndPr.slice(hash + 1))) {
      branch = branchAndPr.slice(0, hash);
      prNumber = Number(branchAndPr.slice(hash + 1));
    }
    if (!branch) continue;
    entries.push({ host, owner, repo, branch, prNumber });
  }
  return entries;
}

function matchingAllowEntries(allowEntries, repo, branch) {
  const host = repo.host.toLowerCase();
  const owner = repo.owner.toLowerCase();
  const name = repo.repo.toLowerCase();
  return allowEntries.filter((entry) => entry.host === host && entry.owner === owner && entry.repo === name && entry.branch === branch);
}

/** Queries GitHub via `gh` for open pull requests on `(repo, branch)`. Fails closed as `unknown`. */
function lookupOpenPrs(repo, branch, { spawnGh, env }) {
  const result = spawnGh(
    ["pr", "list", "--repo", repo.repoArg, "--head", branch, "--state", "open", "--json", "number,url,headRefName"],
    { encoding: "utf8", timeout: GH_TIMEOUT_MS, windowsHide: true, env },
  );
  if (!result || result.error || result.status !== 0) {
    const rawDetail = result?.error?.code || result?.error?.message || String(result?.stderr ?? "").trim() || `gh exited ${result?.status ?? "unknown"}`;
    const cleanDetail = rawDetail.replace(/[\r\n]+/gu, " ").slice(0, 160);
    return { state: "unknown", detail: `gh pr list failed (${cleanDetail})` };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(result.stdout ?? ""));
  } catch {
    return { state: "unknown", detail: "gh pr list returned invalid JSON" };
  }
  if (!Array.isArray(parsed)) {
    return { state: "unknown", detail: "gh pr list did not return a JSON array" };
  }
  const matching = parsed.filter((pr) => isRecord(pr) && (typeof pr.headRefName !== "string" || pr.headRefName === branch));
  return matching.length > 0
    ? { state: "open_pr", prs: matching }
    : { state: "no_open_pr", prs: [] };
}

function buildForcePushDenial({ repo, branch, prs, unknownDetail }) {
  const targetLabel = repo && branch ? `${repo.repoArg} branch ${branch}` : repo ? repo.repoArg : "an unresolved destination";
  const allowExample = repo && branch ? `${repo.repoArg}:${branch}` : "<owner>/<repo>:<branch>";
  if (prs && prs.length > 0) {
    const prList = prs.map((pr) => (pr.url ? `#${pr.number} (${pr.url})` : `#${pr.number}`)).join(", ");
    return `${FORCE_PUSH_FIRST_SENTENCE} Desk refused this force push to ${targetLabel} because open PR ${prList} uses that branch. To remove a stray committed file without rewriting PR history, run git rm --cached <path>, make a new commit, and push normally. If the operator explicitly approved this exact force push, have them set DESK_ALLOW_OPEN_PR_FORCE_PUSH="${allowExample}" (server branch protections still apply).`;
  }
  return `${FORCE_PUSH_FIRST_SENTENCE} Desk refused this force push to ${targetLabel} because open-PR status is unknown (${unknownDetail}), and an unknown status is never treated as having no open PR. To remove a stray committed file without rewriting history, run git rm --cached <path>, make a new commit, and push normally. If the operator explicitly approved this exact force push, have them set DESK_ALLOW_OPEN_PR_FORCE_PUSH="${allowExample}" (server branch protections still apply).`;
}

function checkForcePush(inv, ctx) {
  const parsed = parsePushArgs(inv.subArgs);
  if (!parsed.isForcePush) return null;

  const { repo, targets } = resolvePushTargets(inv, parsed, ctx);
  const allowEntries = parseAllowEntries(ctx.env.DESK_ALLOW_OPEN_PR_FORCE_PUSH);

  for (const target of targets) {
    if (target.unknown || !repo) {
      return buildForcePushDenial({ repo, branch: null, prs: null, unknownDetail: target.detail });
    }
    const matches = matchingAllowEntries(allowEntries, repo, target.branch);
    if (matches.some((entry) => entry.prNumber === null)) {
      continue;
    }
    const lookup = lookupOpenPrs(repo, target.branch, ctx);
    if (lookup.state === "no_open_pr") continue;
    if (lookup.state === "open_pr") {
      const allowedPrNumbers = new Set(matches.map((entry) => entry.prNumber).filter((n) => n !== null));
      if (allowedPrNumbers.size > 0 && lookup.prs.every((pr) => allowedPrNumbers.has(Number(pr.number)))) {
        continue;
      }
      return buildForcePushDenial({ repo, branch: target.branch, prs: lookup.prs, unknownDetail: null });
    }
    return buildForcePushDenial({ repo, branch: target.branch, prs: null, unknownDetail: lookup.detail });
  }
  return null;
}

/** Parses `git add` arguments to detect `-A` / `--all` / `--no-ignore-removal` (including bundled short flags) and scoped pathspecs. */
function parseAddArgs(subArgs) {
  let isAddAll = false;
  let isDryRun = false;
  const pathspecs = [];
  const dryRunArgs = [];
  let afterDoubleDash = false;
  let hasDynamicPathspec = false;

  for (let i = 0; i < subArgs.length; i += 1) {
    const t = subArgs[i];
    const v = t.value;

    if (!afterDoubleDash) {
      if (v === "--") {
        afterDoubleDash = true;
        dryRunArgs.push("--");
        continue;
      }
      if (v === "--all" || v === "--no-ignore-removal") {
        isAddAll = true;
        dryRunArgs.push(v);
        continue;
      }
      if (v === "--dry-run" || v === "-n") {
        isDryRun = true;
        continue;
      }
      if (v === "--quiet" || v === "-q") {
        continue;
      }
      if (ADD_VALUE_OPTS.has(v)) {
        dryRunArgs.push(v);
        if (subArgs[i + 1]) {
          dryRunArgs.push(subArgs[i + 1].value);
          if (subArgs[i + 1].dynamic) hasDynamicPathspec = true;
          i += 1;
        }
        continue;
      }
      if (v.startsWith("--")) {
        dryRunArgs.push(v);
        continue;
      }
      if (v.startsWith("-") && v.length > 1) {
        let filtered = "-";
        for (let j = 1; j < v.length; j += 1) {
          const ch = v[j];
          if (ch === "A") isAddAll = true;
          if (ch === "n") isDryRun = true;
          if (ch !== "q" && ch !== "n") filtered += ch;
        }
        if (filtered.length > 1) dryRunArgs.push(filtered);
        continue;
      }
    }

    if (t.dynamic) hasDynamicPathspec = true;
    pathspecs.push(v);
    dryRunArgs.push(v);
  }

  return { isAddAll, isDryRun, pathspecs, dryRunArgs, hasDynamicPathspec };
}

function isSymlinkInWorkingTreeOrIndex(inv, repoTop, relPath, ctx) {
  try {
    const fullPath = path.join(repoTop, relPath);
    if (fs.lstatSync(fullPath).isSymbolicLink()) return true;
  } catch {
    // Path may not be readable directly; fall through to git index check.
  }
  // Windows clones with core.symlinks=false store tracked symlinks as regular files on disk with index mode 120000.
  const topInv = inv.gitDir ? inv : { ...inv, cwd: repoTop };
  const stage = gitText(topInv, ["ls-files", "--stage", "--", relPath], ctx);
  if (stage) {
    for (const line of stage.split(/\r?\n/u)) {
      if (line.startsWith("120000 ")) return true;
    }
  }
  return false;
}

/** Parses `git diff --raw -z` / `git diff-tree --raw -r -z` output into `{ mode, status, path }` records. */
function parseRawDiffZ(stdout) {
  const entries = [];
  if (typeof stdout !== "string" || stdout === "") return entries;
  const parts = stdout.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const meta = parts[i];
    if (!meta || !meta.startsWith(":")) continue;
    const fields = meta.slice(1).trim().split(/\s+/u);
    if (fields.length < 5) continue;
    const newMode = fields[1];
    const status = fields[4];
    const filePath = parts[i + 1];
    if (!filePath) break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const destPath = parts[i + 2];
      i += 2;
      if (destPath) entries.push({ mode: newMode, status, path: destPath });
    } else {
      i += 1;
      entries.push({ mode: newMode, status, path: filePath });
    }
  }
  return entries;
}

function formatStagingWarning({ symlinks, nodeModules, verb }) {
  const reasons = [];
  if (symlinks.length > 0) reasons.push(`symlink mode 120000 (${symlinks.slice(0, 5).join(", ")}${symlinks.length > 5 ? ` and ${symlinks.length - 5} more` : ""})`);
  if (nodeModules.length > 0) reasons.push(`node_modules path (${nodeModules.slice(0, 5).join(", ")}${nodeModules.length > 5 ? ` and ${nodeModules.length - 5} more` : ""})`);
  const example = symlinks[0] || nodeModules[0];
  return `Desk staging warning: git add -A ${verb} ${reasons.join(" and ")}. Nothing was unstaged or deleted so another writer's staged work stays intact. Unstage an unintended path with git restore --staged "${example}", or if already committed remove it with git rm --cached "${example}", a new commit, and a normal push.`;
}

function inspectPreAdd(inv, parsedAdd, ctx) {
  if (!parsedAdd.isAddAll || parsedAdd.isDryRun || inv.cwdUnknown || parsedAdd.hasDynamicPathspec) return null;
  const repoTop = gitText(inv, ["rev-parse", "--show-toplevel"], ctx);
  if (!repoTop) return null;

  const dryRun = runGit(inv, ["-c", "core.quotePath=false", "add", "--dry-run", ...parsedAdd.dryRunArgs], ctx);
  if (!dryRun || dryRun.error || dryRun.status !== 0) return null;

  const symlinks = [];
  const nodeModules = [];
  const seenSym = new Set();
  const seenNm = new Set();

  for (const line of String(dryRun.stdout ?? "").split(/\r?\n/u)) {
    const match = /^add '(.+)'$/u.exec(line);
    if (!match) continue;
    const relPath = match[1].replace(/\\/gu, "/");
    if (NODE_MODULES_RE.test(relPath) && !seenNm.has(relPath)) {
      seenNm.add(relPath);
      nodeModules.push(relPath);
    }
    if (isSymlinkInWorkingTreeOrIndex(inv, repoTop, relPath, ctx) && !seenSym.has(relPath)) {
      seenSym.add(relPath);
      symlinks.push(relPath);
    }
  }

  if (symlinks.length === 0 && nodeModules.length === 0) return null;
  return formatStagingWarning({ symlinks, nodeModules, verb: "will stage" });
}

function collectRawDiffFindings(rawStdout) {
  const symlinks = [];
  const nodeModules = [];
  const seenSym = new Set();
  const seenNm = new Set();
  for (const entry of parseRawDiffZ(rawStdout)) {
    if (entry.status === "D") continue;
    const relPath = entry.path.replace(/\\/gu, "/");
    if (entry.mode === "120000" && !seenSym.has(relPath)) {
      seenSym.add(relPath);
      symlinks.push(relPath);
    }
    if (NODE_MODULES_RE.test(relPath) && !seenNm.has(relPath)) {
      seenNm.add(relPath);
      nodeModules.push(relPath);
    }
  }
  return { symlinks, nodeModules };
}

function inspectPostAdd(inv, parsedAdd, hasLaterCommit, ctx) {
  if (!parsedAdd.isAddAll || parsedAdd.isDryRun || inv.cwdUnknown || parsedAdd.hasDynamicPathspec) return null;
  const hasHead = Boolean(gitText(inv, ["rev-parse", "--verify", "-q", "HEAD"], ctx));
  const base = hasHead ? "HEAD" : EMPTY_TREE_SHA;
  const pathspecArgs = parsedAdd.pathspecs.length > 0 ? ["--", ...parsedAdd.pathspecs] : [];

  const diff = runGit(inv, ["-c", "core.quotePath=false", "diff", "--cached", "--raw", "-z", base, ...pathspecArgs], ctx);
  let findings = diff && !diff.error && diff.status === 0
    ? collectRawDiffFindings(diff.stdout)
    : { symlinks: [], nodeModules: [] };

  if (findings.symlinks.length === 0 && findings.nodeModules.length === 0 && hasLaterCommit && hasHead) {
    const commitDiff = runGit(inv, ["-c", "core.quotePath=false", "diff-tree", "--no-commit-id", "--raw", "-r", "-z", "HEAD", ...pathspecArgs], ctx);
    if (commitDiff && !commitDiff.error && commitDiff.status === 0) {
      findings = collectRawDiffFindings(commitDiff.stdout);
    }
  }

  if (findings.symlinks.length === 0 && findings.nodeModules.length === 0) return null;
  return formatStagingWarning({ ...findings, verb: "staged" });
}

function formatDeny(host, reason) {
  if (host === "claude") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    };
  }
  return { permissionDecision: "deny", permissionDecisionReason: reason };
}

function formatWarning(host, phase, warning) {
  if (host === "claude") {
    return phase === "pre"
      ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", additionalContext: warning } }
      : { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: warning } };
  }
  return phase === "pre"
    ? { permissionDecision: "allow", additionalContext: warning }
    : { additionalContext: warning };
}

function postToolFailed(payload) {
  if (payload?.toolResult?.resultType === "failure" || payload?.toolResult?.isError === true) return true;
  if (payload?.tool_response?.is_error === true || payload?.is_error === true) return true;
  if (typeof payload?.tool_response?.exit_code === "number" && payload.tool_response.exit_code !== 0) return true;
  return false;
}

/**
 * Evaluates a Claude Code or Copilot CLI `PreToolUse`/`PostToolUse` payload for git force-push and staging rules,
 * and for bash associative arrays that stall Claude Code's shell safety parser.
 * Returns `{}` when no guard applies.
 */
function decide(payload, options = {}) {
  try {
    if (!isRecord(payload)) return {};
    const host = options.host ?? (typeof payload.tool_name === "string" ? "claude" : "copilot");
    const phase = options.phase ?? "pre";
    const toolName = payload.tool_name ?? payload.toolName;
    if (typeof toolName !== "string" || !SHELL_TOOL.test(toolName)) return {};

    let args = payload.tool_input ?? payload.toolArgs;
    if (typeof args === "string") args = JSON.parse(args);
    if (!isRecord(args) || typeof args.command !== "string") return {};

    const command = args.command;
    const isPowerShell = /powershell$/iu.test(toolName);
    if (host === "claude" && phase === "pre" && !isPowerShell && ASSOC_ARRAY_RE.test(command)) {
      return formatDeny(host, ASSOC_ARRAY_DENIAL);
    }
    if (!/\bgit(?:\.exe)?\b/iu.test(command)) return {};
    if (phase === "post" && postToolFailed(payload)) return {};

    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? os.homedir();
    const initialCwd = typeof payload.cwd === "string" && payload.cwd.trim() !== "" ? payload.cwd : process.cwd();
    const ctx = {
      env,
      homeDir,
      spawnGit: options.spawnGit ?? defaultSpawnGit,
      spawnGh: options.spawnGh ?? defaultSpawnGh,
    };

    const invocations = extractGitInvocations(command, { isPowerShell, initialCwd, homeDir });
    if (invocations.length === 0) return {};

    if (phase === "pre") {
      for (const inv of invocations) {
        if (inv.subcommand === "push") {
          const denial = checkForcePush(inv, ctx);
          if (denial) return formatDeny(host, denial);
        }
      }
      const warnings = [];
      for (const inv of invocations) {
        if (inv.subcommand === "add" && !inv.precededByOtherCommand) {
          const warning = inspectPreAdd(inv, parseAddArgs(inv.subArgs), ctx);
          if (warning) warnings.push(warning);
        }
      }
      if (warnings.length > 0) return formatWarning(host, "pre", warnings.join("\n"));
      return {};
    }

    // phase === "post": catches `git add -A` when preceded by commands in the same shell call that may have created files.
    const warnings = [];
    for (let i = 0; i < invocations.length; i += 1) {
      const inv = invocations[i];
      if (inv.subcommand === "add" && inv.precededByOtherCommand) {
        const hasLaterCommit = invocations.slice(i + 1).some((later) => later.subcommand === "commit");
        const warning = inspectPostAdd(inv, parseAddArgs(inv.subArgs), hasLaterCommit, ctx);
        if (warning) warnings.push(warning);
      }
    }
    if (warnings.length > 0) return formatWarning(host, "post", warnings.join("\n"));
    return {};
  } catch {
    return {};
  }
}

function main(argv = process.argv.slice(2), stdin = process.stdin, stdout = process.stdout, stderr = process.stderr) {
  const host = argv[0] === "claude" ? "claude" : "copilot";
  const phase = argv[1] === "post" ? "post" : "pre";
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
        message: `Send a smaller hook payload: Desk git guard limits input to ${MAX_STDIN} bytes. The call was left unchanged.`,
      };
      stderr.write(`${failure.code}: ${failure.message}\n`);
    } else {
      input += chunk;
    }
  });
  stdin.on("end", () => {
    let payload = null;
    if (!oversized) {
      try { payload = JSON.parse(input); } catch { /* not JSON: leave the call alone */ }
    }
    stdout.write(`${JSON.stringify(decide(payload, { host, phase }))}\n`);
  });
}

module.exports = {
  main,
  decide,
  FORCE_PUSH_FIRST_SENTENCE,
  ASSOC_ARRAY_DENIAL,
};
