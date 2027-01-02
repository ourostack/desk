"use strict";

// PreToolUse / PostToolUse notes for shell commands in Copilot CLI and Claude Code. It shows the agent what it needs to know
// and lets it choose (Ari: "no handcuffs, ever - shift left"; `content-routing`, "Show, and let them choose"). The command goes
// ahead and the note arrives beside its result, so each note also says how to undo what ran:
//   1. A force push to main or master, to a branch with an open PR, or when that can't be looked up. A clean
//      `--force-with-lease=<branch>:<sha>` push to a single-writer PR on a rebase merge queue gets no note, nor does a branch
//      named in DESK_ALLOW_OPEN_PR_FORCE_PUSH.
//   2. `git add -A` that stages a symlink (mode 120000) or a `node_modules` path.
//   3. `gh run watch` and `gh pr checks --watch` faster than once a minute, which drained the account's shared GitHub quota
//      (2026-10-01 and 2026-11-29).
//   4. On macOS, a plugin inspection that might start a sign-in helper under a changed HOME.
//   5. `git merge` or `git pull` of the base branch into a branch whose open PR lands through a merge queue that rebases. The
//      queue drops that merge commit and the conflict fixes in it (four hours lost on ourostack/ouroboros#3762).
//   6. `git pull`, `git rebase` or `git stash` in a desk's shared main checkout. Other sessions commit there at any moment, so a
//      hand-run rebase has left `main` detached with their unsaved files in an autostash (2026-10-08, 2026-10-09, 2027-01-01).
//      `desk_save` does the same job for named paths without touching anyone else's files.
// Desk stops the first try per agent for credential prints, Mac Keychain risks, and (Claude Bash only) variable or
// scripted removals and associative arrays. A permission prompt can stall a helper before it gets result context.
// The first command of an issue drain Desk has replaced is stopped too, to say so (mcp/src/runtime/replaced-drain.cjs).
// A repeat goes to the host's usual checks. Without tracking, the note can only accompany the result.
//
// Plain CommonJS with Node built-ins only, so it starts quickly on macOS, Linux, and Windows.

const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { replacedNote, HELD } = require("../../mcp/src/runtime/replaced-drain.cjs");

const MAX_STDIN = 262144;
const MAX_HOSTS_BYTES = 64 * 1024;
const MAX_UPSTREAM_PROBES = 5;
const GIT_TIMEOUT_MS = 5000;
const GH_TIMEOUT_MS = 4000;
const MAX_INLINE_DEPTH = 8;
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const SHELL_TOOL = /(?:^|[^a-z_])(?:bash|powershell)$/iu;
const NODE_MODULES_RE = /(?:^|\/)node_modules(?:\/|$)/u;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const COPILOT_LOGIN_SUFFIX_RE = /^(?:[A-Za-z0-9]|_(?:2D|5F|2E|5B|5D)_)+$/iu;
const AUTH_REQUEST_URL_RE = /https?:\/\/\S*authorization_request=\S*/giu;
const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const PWSH_SHELLS = new Set(["pwsh", "powershell", "powershell.exe", "pwsh.exe"]);
const EXEC_COMMANDS = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "ksh93", "mksh", "pdksh", "ash", "busybox",
  "csh", "tcsh", "fish", "rbash", "rksh", "rzsh", "nu", "elvish", "oil", "osh", "ysh", "ion",
  "pwsh", "powershell", "powershell.exe", "pwsh.exe", "cmd", "cmd.exe", "wsl", "wsl.exe",
  "eval", "source", ".", "fc", "builtin",
  "xargs", "parallel", "sudo", "su", "doas", "ssh", "rsh", "mosh",
  "docker", "podman", "kubectl", "helm", "vagrant", "nix-shell", "nix",
  "chroot", "unshare", "nsenter", "screen", "tmux", "at", "batch", "script", "expect",
  "make", "gmake", "just", "watch", "entr", "find",
  "node", "deno", "bun", "tsx",
  "python", "python3", "ruby", "perl", "php", "lua",
  "awk", "gawk", "mawk", "nawk", "osascript", "tclsh",
]);
const EXEC_COMMAND_RE = /^(?:(?:ba|da|z|k|mk|pdk|a|c|tc|rba|rk|rz)?sh|fish|pwsh|powershell|cmd|python(?:\d+(?:\.\d+)*)?|ruby(?:\d+(?:\.\d+)*)?|perl(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|node(?:\d+)?)(?:\.exe)?$/iu;
const VAR_SETTER_COMMANDS = new Set(["export", "local", "declare", "typeset", "readonly", "read", "mapfile", "readarray"]);
const FILE_WRITE_COMMANDS = new Set(["tee", "dd", "cp", "install"]);
const EXEC_GIT_SUBCOMMANDS = new Set(["rebase", "bisect", "submodule", "filter-branch", "alias", "difftool", "mergetool", "shell"]);
const SHELL_KEYWORD_PREFIXES = new Set(["!", "if", "then", "elif", "else", "do", "while", "until", "coproc"]);
const LEADING_REDIR_STANDALONE_RE = /^(?:\d*(?:>>?|>\|?|<>|>&|<&|<)|&>>?)$/u;
const LEADING_REDIR_ATTACHED_RE = /^(?:\d*(?:>>?|>\|?|<>|>&|<&|<)|&>>?).+$/u;
const OUTPUT_REDIR_STANDALONE_RE = /^(?:\d*(?:>>|>\||<>|>(?!&))|&>>?)$/u;
const OUTPUT_REDIR_ATTACHED_RE = /^(?:\d*(?:>>|>\||<>|>(?!&))|&>>?)(.+)$/u;
const SAFE_PATH_TOOL_NAMES = new Set([
  "gh", "git", "cat", "rm", "mv", "cp", "mkdir", "ls", "echo", "printf",
  "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "sed", "tr", "sort", "uniq",
  "diff", "stat", "touch", "test", "[", "true", "false", "jq", "yq", "curl", "wget",
  "pbcopy", "pbpaste", "xclip", "xsel", "wl-copy", "clip", "clip.exe", "base64", "shasum", "sha256sum", "md5", "md5sum",
]);
const CD_COMMANDS = new Set(["cd", "pushd", "chdir", "set-location", "sl"]);
const READONLY_GIT_SUBS = new Set(["status", "diff", "log", "branch", "rev-parse", "show", "ls-files", "remote", "config"]);
const GIT_GLOBAL_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const PUSH_VALUE_OPTS = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"]);
const ADD_VALUE_OPTS = new Set(["--chmod", "--pathspec-from-file"]);
const PROTECTED_BRANCH_NAMES = new Set(["main", "master"]);
const HEX_SHA_RE = /^[0-9a-f]{7,64}$/iu;
const FULL_OID_RE = /^[0-9a-f]{40,64}$/iu;
const GITHUB_WEB_FLOW_EMAIL_RE = /^noreply@(?:github\.com|[a-z0-9.-]+\.ghe\.com)$/iu;
const REBASE_QUEUE_PR_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { " +
  "viewer { login } " +
  "repository(owner: $owner, name: $repo) { " +
  "defaultBranchRef { name } " +
  "pullRequest(number: $number) { " +
  "number state url baseRefName headRefName headRefOid isMergeQueueEnabled " +
  "mergeQueue { configuration { mergeMethod } } " +
  "author { login } " +
  "commits(first: 100) { " +
  "totalCount pageInfo { hasNextPage } " +
  "nodes { commit { oid committedViaWeb author { user { login } } " +
  "authors(first: 10) { totalCount pageInfo { hasNextPage } nodes { user { login } } } " +
  "committer { user { login } email } } } " +
  "} } } }";
const BASE_MERGE_QUERY =
  "query($owner: String!, $repo: String!, $branch: String!) { " +
  "repository(owner: $owner, name: $repo) { ...found parent { ...found } } } " +
  "fragment found on Repository { nameWithOwner pullRequests(headRefName: $branch, states: OPEN, first: 20) { nodes { " +
  "number baseRefName headRepository { nameWithOwner } mergeQueue { configuration { mergeMethod } } } } }";
const MERGE_VALUE_OPTS = new Set([
  "-m", "--message", "-F", "--file", "-s", "--strategy", "-X", "--strategy-option", "--into-name", "--cleanup",
  "--depth", "--deepen", "--shallow-since", "--shallow-exclude", "-o", "--server-option", "--upload-pack", "-j", "--jobs", "--refmap",
]);
// These don't make a merge commit on this branch: they finish or undo a merge, or squash, fast-forward or rebase.
const NO_MERGE_COMMIT_OPTS = new Set(["--abort", "--continue", "--quit", "--squash", "--ff-only", "--dry-run"]);
const FORCE_PUSH_FIRST_SENTENCE = "Make sure this force push dropped nobody's commits.";
const SHARED_DESK_NOTE =
  "Use desk_save with your file paths to save desk files; don't pull, rebase or stash here by hand. This is a desk's shared " +
  "checkout, and other sessions commit to it at any moment. A hand-run rebase has left main detached mid-rebase with their " +
  "unsaved files in a stash. desk_save commits only the paths you name, catches up with origin and pushes. " +
  "Check now. If git status says a rebase is in progress, finish it with git rebase --continue; Git puts the autostash back " +
  "itself. If Git said applying the autostash caused conflicts, find that entry in git stash list and pop it by number " +
  "(git stash pop stash@{N}), never just the top one, which may be another session's. Never drop a stash or reset. " +
  "For code changes, work in your own worktree (git worktree add <dir> -b <branch> origin/main).";
const SHARED_DESK_SUBCOMMANDS = new Set(["pull", "rebase", "stash"]);
const STASH_OTHER = new Set(["list", "show", "pop", "apply", "drop", "branch", "clear", "create", "store"]);
const SHOWN_LATE = "This note arrived with the result. If a secret printed or a dialog opened, tell the person so they can replace the secret or close the dialog, and don't repeat the secret.";
const MAX_FORCE_PUSH_BRANCHES = 3;
const FORCE_PUSH_LOOKUP_MS = 4000;
const HELD_FIRST_TRY = "This is advice, not a block, and the job can still be done: it comes before the command only because the harm can't be undone. Nothing ran yet. Make the change above, or send the same command again and it runs.";
const BASH_FIRST_TRY = "Nothing ran. Revise this command rather than repeating it. Claude Code still checks permissions.";

const ASSOC_ARRAY_NOTE =
  "Leave out unused Bash associative arrays and check what each key expands to. Claude Code can show an rm permission prompt even when the script deletes nothing.";
const REMOVAL_NOTE =
  "Leave out optional cleanup. For necessary removals, check the exact paths against what the person authorized. " +
  "An empty variable can change the target. Claude Code may show a permission prompt for rm or rmdir in a loop or script.";

const MIN_WATCH_INTERVAL_SECONDS = 60;
const WATCH_INTERVAL_ADVICE = "Add --interval 120 (or more) to gh run watch and gh pr checks --watch, and watch one run at a time.";
const WATCH_INTERVAL_NOTE =
  `${WATCH_INTERVAL_ADVICE} ` +
  "This watch started at the speed you gave it. The defaults poll every 3 to 10 seconds, about 1,200 GitHub API requests an " +
  "hour per watcher, and a few parallel watchers have drained the account's shared quota, failing every agent's gh calls " +
  "with HTTP 403. If this one is still running, stop it and start it again with an interval.";

const BROWSER_HOME_RISK =
  "Playwright's chromium.launch() already starts with an empty temporary profile. So does Puppeteer's launch(). None of the person's settings get in. " +
  "A browser with another HOME can open a macOS Keychain reset dialog on the person's screen, and its default button resets their keychain. " +
  "Give a temporary HOME only to the app under test. " +
  'If you use another HOME anyway, first tell the person, in a message before you run it: a "Keychain Not Found" dialog may open, and they should not press Return, because that resets their keychain.';
const BROWSER_HOME_NOTE = `Leave HOME as it is and run it now: ${BROWSER_HOME_RISK}`;
const KEYCHAIN_TEST_NOTE =
  "Use a mock for Keychain tests or a disposable Mac test account. This inline script calls the macOS Keychain directly. " +
  "It can open a dialog on the person's screen. Never test against, change or reset their Keychain: they can lose their passwords.";
const PLUGIN_HOME_WARNING =
  "Use a mock sign-in helper or a disposable Mac test account for plugin tests. Even read-only commands can start a sign-in helper. " +
  "A changed HOME may lack Library/Keychains and trigger a reset prompt. Never reset a person's Keychain.";

const CREDENTIAL_PRINT_NOTE =
  "Ask the tool for one setting instead, such as npm config get registry or git config --get remote.origin.url. " +
  "Files like ~/.npmrc, ~/.netrc, .git-credentials and .env hold passwords and tokens, and printing them puts the secret " +
  "into the session transcript; agents leaked a package-feed password this way at least five times.";
const CREDENTIAL_READERS = new Set([
  "cat", "head", "tail", "less", "more", "bat", "batcat", "nl", "strings", "xxd", "od", "hexdump", "base64", "tac",
  "grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "type", "get-content", "gc", "select-string", "sls",
]);
const PATTERN_READERS = new Set(["grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "select-string", "sls"]);
const CREDENTIAL_GLOB_RE = /^\.(?:env|npmrc|netrc|pypirc|git-cred)/iu;
const CREDENTIAL_FILE_RE = /^(?:\.npmrc|\.netrc|_netrc|\.pypirc|\.git-credentials|\.env(?:\.(?!example$|sample$|template$|dist$|defaults?$)[\w.-]+)?)$/iu;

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
 * Parses a POSIX heredoc redirection operator (`<<` or `<<-`) starting at `startIndex` (outside quotes).
 * Returns `{ delimiter, quoted, stripTabs, nextIndex }`, or null when `<<<` (here-string) or syntax is invalid.
 */
function readHeredocRedirection(input, startIndex) {
  if (input[startIndex] !== "<" || input[startIndex + 1] !== "<") return null;
  if (input[startIndex + 2] === "<") return null;

  const stripTabs = input[startIndex + 2] === "-";
  let pos = startIndex + (stripTabs ? 3 : 2);
  while (pos < input.length && (input[pos] === " " || input[pos] === "\t")) pos += 1;

  let delimiter = "";
  let quoted = false;
  let hasWord = false;
  let q = null;
  let valid = true;

  while (pos < input.length) {
    const ch = input[pos];
    const next = pos + 1 < input.length ? input[pos + 1] : "";

    if (q === "'") {
      if (ch === "'") q = null;
      else delimiter += ch;
      pos += 1;
      continue;
    }

    if (q === '"') {
      if (ch === '"') {
        q = null;
        pos += 1;
        continue;
      }
      if (ch === "\\" && (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n")) {
        if (next !== "\n") delimiter += next;
        pos += 2;
        continue;
      }
      delimiter += ch;
      pos += 1;
      continue;
    }

    if (
      ch === " " || ch === "\t" || ch === "\n" || ch === "\r" ||
      ch === ";" || ch === "&" || ch === "|" || ch === "<" || ch === ">" || ch === "(" || ch === ")"
    ) {
      break;
    }
    if (ch === "#" && !hasWord) break;

    if (ch === "$" && next === "'") {
      quoted = true;
      hasWord = true;
      pos += 2;
      let closed = false;
      while (pos < input.length) {
        if (input[pos] === "\\") {
          valid = false;
          break;
        }
        if (input[pos] === "'") {
          closed = true;
          pos += 1;
          break;
        }
        delimiter += input[pos];
        pos += 1;
      }
      if (!closed || !valid) {
        valid = false;
        break;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quoted = true;
      hasWord = true;
      q = ch;
      pos += 1;
      continue;
    }

    if (ch === "\\") {
      if (next === "") {
        valid = false;
        pos += 1;
        break;
      }
      if (next === "\n") {
        pos += 2;
        continue;
      }
      if (next === "\r" && pos + 2 < input.length && input[pos + 2] === "\n") {
        pos += 3;
        continue;
      }
      quoted = true;
      hasWord = true;
      delimiter += next;
      pos += 2;
      continue;
    }

    hasWord = true;
    delimiter += ch;
    pos += 1;
  }

  if (!hasWord || q !== null || !valid) return null;
  return { delimiter, quoted, stripTabs, nextIndex: pos };
}

/**
 * Consumes pending POSIX heredoc bodies in FIFO order starting at `bodyStartIndex` (immediately after a line break).
 * Populates `.body` and `.terminated` on each heredoc entry and returns the index where shell lexing resumes.
 */
function consumePendingHeredocs(input, bodyStartIndex, pendingHeredocs) {
  let pos = bodyStartIndex;
  for (const heredoc of pendingHeredocs) {
    const bodyStart = pos;
    let found = false;
    while (pos < input.length) {
      let lineEnd = pos;
      while (lineEnd < input.length && input[lineEnd] !== "\n" && input[lineEnd] !== "\r") {
        lineEnd += 1;
      }
      const line = input.slice(pos, lineEnd);
      const candidate = heredoc.stripTabs ? line.replace(/^\t+/u, "") : line;
      let nextPos = lineEnd;
      if (nextPos < input.length) {
        if (input[nextPos] === "\r" && input[nextPos + 1] === "\n") nextPos += 2;
        else nextPos += 1;
      }
      if (candidate === heredoc.delimiter) {
        heredoc.body = input.slice(bodyStart, pos);
        heredoc.terminated = true;
        pos = nextPos;
        found = true;
        break;
      }
      pos = nextPos;
    }
    if (!found) {
      heredoc.body = input.slice(bodyStart, pos);
      heredoc.terminated = false;
    }
  }
  return pos;
}

function stripUnquotedLineContinuations(text) {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\" && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === "\n") {
        i += 1;
        continue;
      }
      if (next === "\r" && text[i + 2] === "\n") {
        i += 2;
        continue;
      }
      out += `\\${next}`;
      i += 1;
      continue;
    }
    out += text[i];
  }
  return out;
}

function unescapeUnquotedHeredoc(text) {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\" && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === "\n") {
        i += 1;
        continue;
      }
      if (next === "\r" && text[i + 2] === "\n") {
        i += 2;
        continue;
      }
      if (next === "$" || next === "`" || next === "\\") {
        out += next;
        i += 1;
        continue;
      }
    }
    out += text[i];
  }
  return out;
}

/**
 * Extracts `$(...)` and backtick command substitutions from an unquoted POSIX heredoc body.
 * Single and double quotes are literal inside unquoted heredocs, so they must never suppress extraction.
 */
function extractUnquotedHeredocSubstitutions(rawBody) {
  const scripts = [];
  const body = stripUnquotedLineContinuations(rawBody);
  const len = body.length;
  for (let i = 0; i < len; i += 1) {
    const ch = body[i];
    const next = i + 1 < len ? body[i + 1] : "";
    if (ch === "\\" && (next === "$" || next === "`" || next === "\\")) {
      i += 1;
      continue;
    }
    if (ch === "$" && next === "(") {
      const isArith = body[i + 2] === "(";
      const end = findMatchingParen(body, i + 1, false, { isArithmetic: isArith });
      if (end !== -1) {
        scripts.push(body.slice(i + 2, end));
        i = end;
        continue;
      }
      scripts.push(body.slice(i + 2));
      break;
    }
    if (ch === "`") {
      const end = findMatchingBacktick(body, i);
      if (end !== -1) {
        scripts.push(body.slice(i + 1, end));
        i = end;
        continue;
      }
      scripts.push(body.slice(i + 1));
      break;
    }
  }
  return scripts;
}

function isFunctionHeader(tokens) {
  if (tokens.length === 1 && !tokens[0].dynamic && /^[A-Za-z_][A-Za-z0-9_]*\(\)$/u.test(tokens[0].value)) {
    return true;
  }
  if (tokens.length >= 2 && !tokens[0].dynamic && tokens[0].value === "function" && !tokens[1].dynamic) {
    return true;
  }
  return false;
}

/**
 * Splits a shell command string into sequential statements (`&&`, `||`, `;`, `|`, `|&`, `&`, newlines),
 * tracking POSIX heredocs, nested `$(...)` / backtick / `<(...)` substitutions, `( ... )` subshells,
 * and `{ ... }` brace groups without executing anything.
 */
function tokenizeStatements(input, { isPowerShell = false, markOutputRedirects = false, bashArgv = false } = {}) {
  const parameterStart = bashArgv ? /[A-Za-z_{?0-9*@]/u : /[A-Za-z_{?]/u;
  const statements = [];
  let current = [];
  let currentHeredocs = [];
  const heredocsByFd = bashArgv ? new Map() : null;
  let currentSubstitutions = [];
  let currentSubshell = null;
  let currentGroupRange = null;
  let pendingHeredocs = [];
  const groupStack = [];
  let token = "";
  let inToken = false;
  let tokenDynamic = false;
  let tokenQuoted = false;
  let outputRedirect = false;
  let redirect = null;
  let quote = null;

  // In <&3<file the 3 belongs to the copy, not to the following redirect.
  const isIoNumber = () => redirect === null && !tokenQuoted && !tokenDynamic && /^\d+$/u.test(token);

  const pushToken = (ioNumber = false) => {
    if (!inToken) return;
    const word = { value: token, dynamic: tokenDynamic };
    if (outputRedirect) word.outputRedirect = true;
    if (redirect) {
      // A descriptor copy takes the source as it is now, even if a later redirection replaces it.
      const source = redirect.copy && /^\d+$/u.test(token) && heredocsByFd.get(Number(token));
      if (source) heredocsByFd.set(redirect.fd, source);
      else heredocsByFd.delete(redirect.fd);
      redirect = null;
    } else if (!ioNumber) current.push(word);
    token = "";
    inToken = false;
    tokenDynamic = false;
    tokenQuoted = false;
    outputRedirect = false;
  };

  const pushStatement = (separator = null) => {
    pushToken();
    redirect = null;
    if (
      current.length > 0 ||
      currentHeredocs.length > 0 ||
      currentSubstitutions.length > 0 ||
      currentSubshell !== null ||
      currentGroupRange !== null
    ) {
      statements.push({
        tokens: current,
        separator,
        heredocs: currentHeredocs,
        stdinHeredoc: heredocsByFd?.get(0),
        substitutions: currentSubstitutions,
        subshell: currentSubshell,
        groupRange: currentGroupRange,
      });
      current = [];
      currentHeredocs = [];
      currentSubstitutions = [];
      currentSubshell = null;
      currentGroupRange = null;
    }
    heredocsByFd?.clear();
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
        const isArith = !isPowerShell && input[i + 2] === "(";
        const end = findMatchingParen(input, i + 1, isPowerShell, { isArithmetic: isArith });
        if (end !== -1) {
          currentSubstitutions.push(input.slice(i + 2, end));
          token += input.slice(i, end + 1);
          tokenDynamic = true;
          i = end;
          continue;
        }
        currentSubstitutions.push(input.slice(i + 2));
        tokenDynamic = true;
      }
      if (!isPowerShell && ch === "`") {
        const end = findMatchingBacktick(input, i);
        if (end !== -1) {
          currentSubstitutions.push(input.slice(i + 1, end));
          token += input.slice(i, end + 1);
          tokenDynamic = true;
          i = end;
          continue;
        }
        currentSubstitutions.push(input.slice(i + 1));
        tokenDynamic = true;
      }
      if (ch === "$" && parameterStart.test(next)) tokenDynamic = true;
      token += ch;
      continue;
    }

    // Outside quotes
    if (!isPowerShell && ch === "\\" && (next === "\n" || (next === "\r" && input[i + 2] === "\n"))) {
      i += next === "\r" ? 2 : 1;
      continue;
    }

    if (ch === "#" && !inToken) {
      while (i < len && input[i] !== "\n" && input[i] !== "\r") i += 1;
      i -= 1;
      continue;
    }

    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && next === "\n") i += 1;
      pushStatement("\n");
      if (!isPowerShell && pendingHeredocs.length > 0) {
        const consumedUntil = consumePendingHeredocs(input, i + 1, pendingHeredocs);
        pendingHeredocs = [];
        i = consumedUntil - 1;
      }
      continue;
    }

    if (ch === " " || ch === "\t") {
      pushToken();
      continue;
    }

    if (ch === ";") {
      pushStatement(";");
      continue;
    }

    // Only argv operands can be deletion targets. Keep substitutions in redirections, but omit the redirection words.
    if (bashArgv && (ch === "<" || ch === ">" || ch === "&")) {
      const op = /^(?:<<<|<(?![<(])[>&]?|>(?!\()[>&|]?|&>>?)/u.exec(input.slice(i));
      if (op) {
        const ioNumber = ch !== "&" && isIoNumber();
        const fd = ioNumber ? Number(token) : ch === "<" ? 0 : 1;
        pushToken(ioNumber);
        redirect = { fd, copy: op[0] === "<&" || op[0] === ">&" };
        i += op[0].length - 1;
        continue;
      }
    }

    // Mark the operator before stripping quotes: >"file name" redirects, but ">file" is an argument.
    if (markOutputRedirects && ch === ">" && !tokenQuoted && /^\d*$/u.test(token)) outputRedirect = true;
    if (ch === "&") {
      if (!isPowerShell && inToken && (token.endsWith(">") || token.endsWith("<"))) {
        token += "&";
        continue;
      }
      if (!isPowerShell && !inToken && next === ">") {
        inToken = true;
        outputRedirect = markOutputRedirects;
        token = "&>";
        i += 1;
        continue;
      }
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
      if (!isPowerShell && inToken && token.endsWith(">")) {
        token += "|";
        continue;
      }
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

    if (!isPowerShell && ch === "<" && next === "<") {
      if (input[i + 2] === "<") {
        pushToken();
        let endLt = i + 2;
        while (endLt + 1 < len && input[endLt + 1] === "<") endLt += 1;
        current.push({ value: input.slice(i, endLt + 1), dynamic: false });
        i = endLt;
        continue;
      }
      const redir = readHeredocRedirection(input, i);
      if (redir) {
        // Consume every body in order, but only the last redirection of fd 0 supplies the shell's script.
        const ioNumber = isIoNumber();
        const fd = ioNumber ? Number(token) : 0;
        pushToken(ioNumber);
        const hd = {
          delimiter: redir.delimiter,
          quoted: redir.quoted,
          stripTabs: redir.stripTabs,
          body: "",
          terminated: false,
        };
        heredocsByFd?.set(fd, hd);
        currentHeredocs.push(hd);
        pendingHeredocs.push(hd);
        i = redir.nextIndex - 1;
        continue;
      }
    }

    if (!isPowerShell && (ch === "<" || ch === ">") && next === "(") {
      const end = findMatchingParen(input, i + 1, false);
      if (end !== -1) {
        inToken = true;
        tokenDynamic = true;
        currentSubstitutions.push(input.slice(i + 2, end));
        token += input.slice(i, end + 1);
        i = end;
        continue;
      }
      currentSubstitutions.push(input.slice(i + 2));
      tokenDynamic = true;
    }

    if (!isPowerShell && ch === "(" && next === "(" && !inToken) {
      const end = findMatchingParen(input, i, false, { isArithmetic: true });
      if (end !== -1) {
        const inner = input.slice(i + 2, end - 1);
        currentSubstitutions.push(...extractUnquotedHeredocSubstitutions(inner));
        current.push({ value: input.slice(i, end + 1), dynamic: false });
        i = end;
        continue;
      }
      currentSubstitutions.push(input.slice(i + 2));
    }

    if (ch === "(" && !inToken && current.length === 0 && currentSubshell === null && currentGroupRange === null) {
      const end = findMatchingParen(input, i, isPowerShell);
      if (end !== -1) {
        currentSubshell = input.slice(i + 1, end);
        i = end;
        continue;
      }
      currentSubstitutions.push(input.slice(i + 1));
    }

    if (ch === "{" && !inToken && (current.length === 0 || isFunctionHeader(current))) {
      if (current.length > 0) pushStatement("{");
      groupStack.push(statements.length);
      continue;
    }

    if (ch === "}" && !inToken && current.length === 0 && groupStack.length > 0) {
      const startIdx = groupStack.pop();
      currentGroupRange = [startIdx, statements.length];
      continue;
    }

    if (ch === "'" || ch === '"') {
      inToken = true;
      tokenQuoted = true;
      quote = ch;
      continue;
    }

    if (ch === "$" && next === "(") {
      const isArith = !isPowerShell && input[i + 2] === "(";
      const end = findMatchingParen(input, i + 1, isPowerShell, { isArithmetic: isArith });
      if (end !== -1) {
        inToken = true;
        tokenDynamic = true;
        currentSubstitutions.push(input.slice(i + 2, end));
        token += input.slice(i, end + 1);
        i = end;
        continue;
      }
      inToken = true;
      tokenDynamic = true;
      currentSubstitutions.push(input.slice(i + 2));
    }

    if (!isPowerShell && ch === "`") {
      const end = findMatchingBacktick(input, i);
      if (end !== -1) {
        inToken = true;
        tokenDynamic = true;
        currentSubstitutions.push(input.slice(i + 1, end));
        token += input.slice(i, end + 1);
        i = end;
        continue;
      }
      inToken = true;
      tokenDynamic = true;
      currentSubstitutions.push(input.slice(i + 1));
    }

    if (!isPowerShell && ch === "\\" && next !== "") {
      inToken = true;
      tokenQuoted = true;
      token += next;
      i += 1;
      continue;
    }

    if (isPowerShell && ch === "`" && next !== "") {
      inToken = true;
      tokenQuoted = true;
      token += next;
      i += 1;
      continue;
    }

    if (ch === "$" && parameterStart.test(next)) tokenDynamic = true;
    inToken = true;
    token += ch;
  }

  pushStatement(null);
  return { statements };
}

function findMatchingParen(input, openIndex, isPowerShell, { isArithmetic = false } = {}) {
  let depth = 0;
  let quote = null;
  let pendingHeredocs = [];
  let atWordStart = true;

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
      if (!isPowerShell && ch === "\\" && next !== "") {
        i += 1;
        continue;
      }
      if (isPowerShell && ch === "`" && next !== "") {
        i += 1;
        continue;
      }
      if (ch === "$" && next === "(") {
        const innerArith = !isPowerShell && input[i + 2] === "(";
        const innerEnd = findMatchingParen(input, i + 1, isPowerShell, { isArithmetic: innerArith });
        if (innerEnd !== -1) {
          i = innerEnd;
          continue;
        }
      }
      if (ch === '"') quote = null;
      continue;
    }

    if (!isPowerShell && ch === "\\" && (next === "\n" || (next === "\r" && input[i + 2] === "\n"))) {
      i += next === "\r" ? 2 : 1;
      continue;
    }

    if (!isPowerShell && ch === "#" && atWordStart) {
      while (i < input.length && input[i] !== "\n" && input[i] !== "\r") i += 1;
      i -= 1;
      atWordStart = true;
      continue;
    }

    if (!isPowerShell && ch === "\\" && next !== "") {
      i += 1;
      atWordStart = false;
      continue;
    }

    if (isPowerShell && ch === "`" && next !== "") {
      i += 1;
      atWordStart = false;
      continue;
    }

    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && next === "\n") i += 1;
      if (!isPowerShell && pendingHeredocs.length > 0) {
        const consumedUntil = consumePendingHeredocs(input, i + 1, pendingHeredocs);
        const allTerminated = pendingHeredocs.every((hd) => hd.terminated);
        pendingHeredocs = [];
        if (!allTerminated) return -1;
        i = consumedUntil - 1;
      }
      atWordStart = true;
      continue;
    }

    if (!isPowerShell && !isArithmetic && ch === "<" && next === "<") {
      if (input[i + 2] === "<") {
        while (i + 1 < input.length && input[i + 1] === "<") i += 1;
        atWordStart = true;
        continue;
      }
      const redir = readHeredocRedirection(input, i);
      if (redir) {
        pendingHeredocs.push({
          delimiter: redir.delimiter,
          quoted: redir.quoted,
          stripTabs: redir.stripTabs,
          body: "",
          terminated: false,
        });
        i = redir.nextIndex - 1;
        atWordStart = true;
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      atWordStart = false;
      continue;
    }

    if (ch === "(") {
      depth += 1;
      atWordStart = true;
      continue;
    }

    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
      atWordStart = true;
      continue;
    }

    atWordStart = ch === " " || ch === "\t" || ch === ";" || ch === "&" || ch === "|" || ch === "<" || ch === ">" || ch === "{";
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

/** Strips leading shell keywords, redirections, and wrappers (`FOO=1`, `env`, `command`, `exec`, `time`, `nohup`, `nice`, `timeout`, `&`). */
function unwrapPrefixes(tokens, cwdState, homeDir) {
  let idx = 0;
  let localCwd = cwdState.cwd;
  let localUnknown = cwdState.unknown;
  let sawEnvAssign = false;
  let sawExec = false;
  let sawOpaqueWrapper = false;
  let commandLookup = false;

  while (idx < tokens.length) {
    const t = tokens[idx];
    if (!t) break;
    const v = t.value;
    if (!t.dynamic && SHELL_KEYWORD_PREFIXES.has(v)) {
      idx += 1;
      continue;
    }
    if (!t.dynamic && LEADING_REDIR_STANDALONE_RE.test(v)) {
      idx += 2;
      continue;
    }
    if (!t.dynamic && LEADING_REDIR_ATTACHED_RE.test(v)) {
      idx += 1;
      continue;
    }
    if (ENV_ASSIGN_RE.test(v)) {
      sawEnvAssign = true;
      idx += 1;
      continue;
    }
    if (!t.dynamic && (v === "&" || v === "command" || v === "exec" || v === "time" || v === "nohup")) {
      if (v === "exec") sawExec = true;
      idx += 1;
      while (idx < tokens.length && tokens[idx].value.startsWith("-") && tokens[idx].value !== "--") {
        if (v === "command" && /^-[pvV]*[vV]/u.test(tokens[idx].value)) commandLookup = true;
        if ((v === "exec" && tokens[idx].value === "-a")) idx += 2;
        else idx += 1;
      }
      if (idx < tokens.length && tokens[idx].value === "--") idx += 1;
      continue;
    }
    if (!t.dynamic && v === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const arg = tokens[idx].value;
        if (arg === "--") { idx += 1; break; }
        if (ENV_ASSIGN_RE.test(arg)) { idx += 1; continue; }
        if (arg === "-S" || arg === "--split-string" || arg.startsWith("--split-string=")) {
          sawOpaqueWrapper = true;
          idx += arg.includes("=") ? 1 : 2;
          continue;
        }
        if (arg === "-u" || arg === "--unset") { idx += 2; continue; }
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
        if (arg.startsWith("-")) {
          if (!arg.startsWith("--") && arg.includes("S")) sawOpaqueWrapper = true;
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (!t.dynamic && v === "nice") {
      idx += 1;
      if (idx < tokens.length && tokens[idx].value === "-n") idx += 2;
      continue;
    }
    if (!t.dynamic && v === "timeout") {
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

  return {
    tokens: tokens.slice(idx),
    cwd: localCwd,
    cwdUnknown: localUnknown,
    sawEnvAssign,
    sawExec,
    sawOpaqueWrapper,
    commandLookup,
  };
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

/** Extracts inline shell commands from `bash -c "..."`, `sh -lc '...'`, `pwsh -Command "..."`, and literal `eval "..."`. */
function extractInlineShellScript(tokens, { inspectDynamicPosix = false } = {}) {
  const name = baseCommandName(tokens[0]?.value);
  if (name === "eval" && !tokens[0]?.dynamic) {
    let start = 1;
    if (tokens[start]?.value === "--") start += 1;
    const rest = tokens.slice(start);
    if (rest.length > 0 && rest.every((t) => !t.dynamic)) {
      return { script: rest.map((t) => t.value).join(" "), isPowerShell: false };
    }
    return null;
  }
  if (POSIX_SHELLS.has(name)) {
    for (let i = 1; i < tokens.length; i += 1) {
      const v = tokens[i].value;
      if (v === "--") break;
      if (!v.startsWith("-")) break;
      if (v === "-c" || (/^-[A-Za-z]*c$/u.test(v) && !v.startsWith("--"))) {
        if (tokens[i + 1] && (inspectDynamicPosix || !tokens[i + 1].dynamic)) {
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

function collectOutputRedirects(tokens) {
  let hasOutputRedirect = false;
  const targets = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (!t || t.dynamic) continue;
    const v = t.value;
    if (OUTPUT_REDIR_STANDALONE_RE.test(v)) {
      hasOutputRedirect = true;
      const target = tokens[i + 1];
      if (target && !target.dynamic && target.value) targets.push(target.value);
      i += 1;
      continue;
    }
    const attached = OUTPUT_REDIR_ATTACHED_RE.exec(v);
    if (attached) {
      hasOutputRedirect = true;
      if (attached[1]) targets.push(attached[1]);
    }
  }
  return { hasOutputRedirect, targets };
}

function isExecGitInvocation(tokens, cwd, cwdUnknown, homeDir) {
  let idx = 1;
  while (idx < tokens.length) {
    const v = tokens[idx].value;
    if (v === "--") { idx += 1; break; }
    if (!v.startsWith("-") || v === "-") break;
    if (v === "-c" || v.startsWith("-c") || v === "--config-env" || v.startsWith("--config-env=")) {
      return true;
    }
    if (GIT_GLOBAL_VALUE_OPTS.has(v)) idx += 2;
    else idx += 1;
  }
  const parsed = parseGitInvocation(tokens, cwd, cwdUnknown, homeDir);
  if (!parsed) return false;
  if (parsed.subcommandDynamic || EXEC_GIT_SUBCOMMANDS.has(parsed.subcommand)) return true;
  return parsed.subArgs.some((arg) => {
    const v = arg.value;
    return v === "-x" || v === "--exec" || v.startsWith("--exec=");
  });
}

function classifyStatement(stmt, cwdState, homeDir, definedFunctions, earlierRedirectTargets) {
  const { hasOutputRedirect, targets } = collectOutputRedirects(stmt.tokens);
  const unwrapped = unwrapPrefixes(stmt.tokens, cwdState, homeDir);
  const tokens = unwrapped.tokens;

  if (tokens.length === 0) {
    for (const target of targets) earlierRedirectTargets.add(target);
    const isExec = unwrapped.sawExec || unwrapped.sawOpaqueWrapper;
    return {
      unwrapped,
      isExec,
      isVarAssign: unwrapped.sawEnvAssign,
      isFileWrite: hasOutputRedirect,
      isLocalScriptExec: isExec,
    };
  }

  const first = tokens[0];
  const cmdName = baseCommandName(first.value);

  if (!first.dynamic && /^[A-Za-z_][A-Za-z0-9_]*\(\)$/u.test(first.value)) {
    definedFunctions.add(first.value.slice(0, -2).toLowerCase());
  } else if (!first.dynamic && cmdName === "function" && tokens[1] && !tokens[1].dynamic) {
    definedFunctions.add(tokens[1].value.replace(/\(\)$/u, "").toLowerCase());
  } else if (!first.dynamic && cmdName === "alias") {
    for (let j = 1; j < tokens.length; j += 1) {
      const eq = tokens[j].value.indexOf("=");
      if (eq > 0) definedFunctions.add(tokens[j].value.slice(0, eq).toLowerCase());
    }
  }

  if (!first.dynamic && cmdName === "tee") {
    for (let j = 1; j < tokens.length; j += 1) {
      const arg = tokens[j];
      if (!arg.dynamic && !arg.value.startsWith("-")) targets.push(arg.value);
    }
  }

  const isVarAssign = !first.dynamic && VAR_SETTER_COMMANDS.has(cmdName);
  const isFileWrite = hasOutputRedirect || (!first.dynamic && FILE_WRITE_COMMANDS.has(cmdName));

  let isExec = unwrapped.sawOpaqueWrapper || first.dynamic;
  if (!isExec) {
    if (EXEC_COMMANDS.has(cmdName) || EXEC_COMMAND_RE.test(cmdName) || definedFunctions.has(cmdName)) {
      isExec = true;
    } else if (isGitBinary(first)) {
      isExec = isExecGitInvocation(tokens, unwrapped.cwd, unwrapped.cwdUnknown, homeDir);
    }
  }

  let isLocalScriptExec = isExec;
  if (!isLocalScriptExec && !first.dynamic) {
    if (cmdName === "chmod") {
      isLocalScriptExec = true;
    } else if (earlierRedirectTargets.has(first.value)) {
      isLocalScriptExec = true;
    } else if (
      (first.value.startsWith("./") || first.value.startsWith("../") || first.value.includes("/") || first.value.includes("\\")) &&
      !SAFE_PATH_TOOL_NAMES.has(cmdName)
    ) {
      isLocalScriptExec = true;
    }
  }

  for (const target of targets) earlierRedirectTargets.add(target);

  return {
    unwrapped,
    isExec,
    isVarAssign,
    isFileWrite,
    isLocalScriptExec,
  };
}

function scriptHasExec(script, { isPowerShell, cwdState, homeDir, depth, definedFunctions, earlierRedirectTargets }) {
  if (depth > MAX_INLINE_DEPTH || typeof script !== "string" || script.trim() === "") return false;
  const { statements } = tokenizeStatements(script, { isPowerShell });
  const localDefined = new Set(definedFunctions);
  const localRedirects = new Set(earlierRedirectTargets);
  for (const stmt of statements) {
    const info = classifyStatement(stmt, cwdState, homeDir, localDefined, localRedirects);
    if (info.isLocalScriptExec) return true;
    if (stmt.subshell && scriptHasExec(stmt.subshell, {
      isPowerShell,
      cwdState,
      homeDir,
      depth: depth + 1,
      definedFunctions: localDefined,
      earlierRedirectTargets: localRedirects,
    })) {
      return true;
    }
    for (const sub of stmt.substitutions) {
      if (scriptHasExec(sub, {
        isPowerShell,
        cwdState,
        homeDir,
        depth: depth + 1,
        definedFunctions: localDefined,
        earlierRedirectTargets: localRedirects,
      })) {
        return true;
      }
    }
  }
  return false;
}

function inspectHeredocBody(hd, { inspectBody, forceInspectHeredocs, isPowerShell, cwd, cwdUnknown, homeDir, depth, invocations }) {
  const effectiveBody = hd.stripTabs ? hd.body.replace(/^\t+/gmu, "") : hd.body;

  // Unquoted heredocs expand $(...) and backtick substitutions in the outer shell regardless of the receiving command.
  if (!hd.quoted) {
    const subScripts = extractUnquotedHeredocSubstitutions(effectiveBody);
    for (const sub of subScripts) {
      const inner = extractGitInvocations(sub, {
        isPowerShell,
        initialCwd: cwd,
        homeDir,
        depth: depth + 1,
        preceded: true,
        forceInspectHeredocs: inspectBody || forceInspectHeredocs,
      });
      if (cwdUnknown) {
        for (const item of inner) item.cwdUnknown = true;
      }
      invocations.push(...inner);
    }
  }

  // Inspect the full heredoc body whenever the heredoc is unterminated or fed to an executing command, pipeline, or capture.
  if (!hd.terminated || inspectBody) {
    const scriptBody = !hd.quoted ? unescapeUnquotedHeredoc(effectiveBody) : effectiveBody;
    const inner = extractGitInvocations(scriptBody, {
      isPowerShell,
      initialCwd: cwd,
      homeDir,
      depth: depth + 1,
      preceded: true,
      forceInspectHeredocs: true,
    });
    if (cwdUnknown) {
      for (const item of inner) item.cwdUnknown = true;
    }
    invocations.push(...inner);
  }
}

/** Extracts all `git` invocations from a shell command string, tracking effective directory, heredocs, and preceding commands. */
function extractGitInvocations(
  command,
  {
    isPowerShell = false,
    initialCwd = process.cwd(),
    homeDir = os.homedir(),
    depth = 0,
    preceded = false,
    forceInspectHeredocs = false,
    parentHasLaterExec = false,
  } = {},
) {
  const invocations = [];
  if (depth > MAX_INLINE_DEPTH || typeof command !== "string" || command.trim() === "") return invocations;

  const { statements } = tokenizeStatements(command, { isPowerShell });
  const cwdState = { cwd: initialCwd, unknown: false };
  const definedFunctions = new Set();
  const earlierRedirectTargets = new Set();
  const infos = statements.map((stmt) => classifyStatement(stmt, cwdState, homeDir, definedFunctions, earlierRedirectTargets));

  // Group statements connected by `|` / `|&` into pipelines.
  const pipelineOf = new Array(statements.length);
  const pipelines = [];
  let pipeStart = 0;
  for (let i = 0; i < statements.length; i += 1) {
    const sep = statements[i].separator;
    const continuesPipe = sep === "|" || sep === "|&";
    if (!continuesPipe || i === statements.length - 1) {
      const indices = [];
      for (let k = pipeStart; k <= i; k += 1) indices.push(k);
      const pipeline = {
        indices,
        executes: indices.some((k) => infos[k].isExec),
        writesFile: indices.some((k) => infos[k].isFileWrite),
        assignsVar: indices.some((k) => infos[k].isVarAssign),
      };
      pipelines.push(pipeline);
      for (const k of indices) pipelineOf[k] = pipeline;
      pipeStart = i + 1;
    }
  }

  // Track `if...fi`, `for/while/until/select...done`, and `case...esac` compound blocks alongside `{ ... }` brace groups
  // so `if ...; then cat <<'EOF'...; fi | sh` propagates executing / file-writing pipeline flags into the block.
  const blockRanges = statements.map((stmt) => stmt.groupRange);
  const ifStack = [];
  const loopStack = [];
  const caseStack = [];
  for (let i = 0; i < statements.length; i += 1) {
    const rawTokens = statements[i].tokens;
    for (let tIdx = 0; tIdx < rawTokens.length; tIdx += 1) {
      const tok = rawTokens[tIdx];
      if (tok.dynamic) break;
      const v = tok.value;
      if (v === "if") { ifStack.push(i); continue; }
      if (v === "for" || v === "while" || v === "until" || v === "select") { loopStack.push(i); break; }
      if (v === "case") { caseStack.push(i); break; }
      if (v === "fi" && ifStack.length > 0) { blockRanges[i] = [ifStack.pop(), i]; break; }
      if (v === "done" && loopStack.length > 0) { blockRanges[i] = [loopStack.pop(), i]; break; }
      if (v === "esac" && caseStack.length > 0) { blockRanges[i] = [caseStack.pop(), i]; break; }
      if (SHELL_KEYWORD_PREFIXES.has(v)) continue;
      break;
    }
  }

  // Propagate executing / file-writing pipeline flags into enclosed `{ ... }` and compound blocks.
  const forcedExec = new Array(statements.length).fill(false);
  const groupWritesFile = new Array(statements.length).fill(false);
  for (let i = statements.length - 1; i >= 0; i -= 1) {
    const range = blockRanges[i];
    if (!range) continue;
    const pipe = pipelineOf[i];
    const [gStart, gEnd] = range;
    if (forcedExec[i] || pipe.executes) {
      for (let j = gStart; j < gEnd; j += 1) forcedExec[j] = true;
    }
    if (groupWritesFile[i] || pipe.writesFile) {
      for (let j = gStart; j < gEnd; j += 1) groupWritesFile[j] = true;
    }
  }

  // Determine whether any statement after index `i` can execute a file or variable created at `i`.
  const hasLaterExec = new Array(statements.length).fill(parentHasLaterExec);
  let seenExecAfter = parentHasLaterExec;
  for (let i = statements.length - 1; i >= 0; i -= 1) {
    hasLaterExec[i] = seenExecAfter;
    if (!seenExecAfter) {
      const stmt = statements[i];
      if (infos[i].isLocalScriptExec) {
        seenExecAfter = true;
      } else if (
        stmt.subshell &&
        scriptHasExec(stmt.subshell, {
          isPowerShell,
          cwdState,
          homeDir,
          depth: depth + 1,
          definedFunctions,
          earlierRedirectTargets,
        })
      ) {
        seenExecAfter = true;
      } else if (
        stmt.substitutions.some((sub) =>
          scriptHasExec(sub, {
            isPowerShell,
            cwdState,
            homeDir,
            depth: depth + 1,
            definedFunctions,
            earlierRedirectTargets,
          }),
        )
      ) {
        seenExecAfter = true;
      }
    }
  }

  let sawMutatingCommand = preceded;

  for (let i = 0; i < statements.length; i += 1) {
    const stmt = statements[i];
    const pipe = pipelineOf[i];
    const unwrapped = unwrapPrefixes(stmt.tokens, cwdState, homeDir);
    const tokens = unwrapped.tokens;
    const downstreamPipelineExecutes = pipe.indices.some((k) => k > i && infos[k].isExec);
    const writesOrCapturesForLaterExec = (pipe.assignsVar || pipe.writesFile || groupWritesFile[i]) && hasLaterExec[i];
    const inspectStatementHeredocs =
      forceInspectHeredocs ||
      forcedExec[i] ||
      pipe.executes ||
      (stmt.subshell !== null && stmt.heredocs.length > 0) ||
      (blockRanges[i] !== null && stmt.heredocs.length > 0) ||
      writesOrCapturesForLaterExec;
    const forceSubInspect =
      forceInspectHeredocs ||
      forcedExec[i] ||
      pipe.executes ||
      writesOrCapturesForLaterExec;

    for (const hd of stmt.heredocs) {
      inspectHeredocBody(hd, {
        inspectBody: inspectStatementHeredocs,
        forceInspectHeredocs: forceSubInspect,
        isPowerShell,
        cwd: unwrapped.cwd,
        cwdUnknown: unwrapped.cwdUnknown,
        homeDir,
        depth,
        invocations,
      });
    }

    for (const sub of stmt.substitutions) {
      const inner = extractGitInvocations(sub, {
        isPowerShell,
        initialCwd: unwrapped.cwd,
        homeDir,
        depth: depth + 1,
        preceded: true,
        forceInspectHeredocs: forceSubInspect,
        parentHasLaterExec: hasLaterExec[i],
      });
      if (unwrapped.cwdUnknown) {
        for (const item of inner) item.cwdUnknown = true;
      }
      invocations.push(...inner);
    }

    if (stmt.subshell !== null) {
      const inner = extractGitInvocations(stmt.subshell, {
        isPowerShell,
        initialCwd: unwrapped.cwd,
        homeDir,
        depth: depth + 1,
        preceded: sawMutatingCommand,
        forceInspectHeredocs: forceSubInspect,
        parentHasLaterExec: hasLaterExec[i],
      });
      if (unwrapped.cwdUnknown) {
        for (const item of inner) item.cwdUnknown = true;
      }
      invocations.push(...inner);
      sawMutatingCommand = true;
    }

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
        forceInspectHeredocs: forceInspectHeredocs || forcedExec[i] || downstreamPipelineExecutes || writesOrCapturesForLaterExec,
        parentHasLaterExec: hasLaterExec[i],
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

  return invocations;
}

function normalizeBranchRef(rawRef) {
  if (typeof rawRef !== "string" || rawRef === "") return null;
  if (rawRef.startsWith("refs/heads/")) {
    const branch = rawRef.slice("refs/heads/".length);
    return branch || null;
  }
  if (rawRef.startsWith("refs/")) return null;
  return rawRef;
}

/**
 * Parses `git push` arguments for every force-push spelling:
 * `--force`, `-f` (and bundled short flags like `-uf`/`-fu`), `--force-with-lease[=...]`,
 * `--force-if-includes`, `--mirror`, and `+refspec` positional arguments (including after `--`).
 */
function parsePushArgs(subArgs) {
  let forceFlag = false;
  let forceWithLease = false;
  let bareForceWithLease = false;
  let forceIfIncludes = false;
  let mirrorFlag = false;
  let allFlag = false;
  let branchesFlag = false;
  let deleteFlag = false;
  let pruneFlag = false;
  let explicitRepo = null;
  let explicitRepoDynamic = false;
  let remotePositional = null;
  let remotePositionalDynamic = false;
  const refspecs = [];
  const forcedRefspecs = [];
  const leaseRefs = [];
  const leaseSpecs = [];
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
      if (v === "--force-with-lease") {
        forceWithLease = true;
        bareForceWithLease = true;
        continue;
      }
      if (v.startsWith("--force-with-lease=")) {
        forceWithLease = true;
        const spec = v.slice("--force-with-lease=".length);
        const colon = spec.indexOf(":");
        if (colon === -1) {
          bareForceWithLease = true;
          if (spec) leaseRefs.push({ value: spec, dynamic: t.dynamic });
          leaseSpecs.push({
            rawSpec: spec,
            rawRef: spec,
            normalizedBranch: normalizeBranchRef(spec),
            expectedSha: null,
            hasColon: false,
            extraColon: false,
            dynamic: t.dynamic,
          });
        } else {
          const rawRef = spec.slice(0, colon);
          const rawExpect = spec.slice(colon + 1);
          if (rawRef) leaseRefs.push({ value: rawRef, dynamic: t.dynamic });
          leaseSpecs.push({
            rawSpec: spec,
            rawRef,
            normalizedBranch: normalizeBranchRef(rawRef),
            expectedSha: rawExpect,
            hasColon: true,
            extraColon: rawExpect.includes(":"),
            dynamic: t.dynamic,
          });
        }
        continue;
      }
      if (v === "--no-force-with-lease") {
        forceWithLease = false;
        bareForceWithLease = false;
        leaseRefs.length = 0;
        leaseSpecs.length = 0;
        continue;
      }
      if (v === "--force-if-includes") { forceIfIncludes = true; continue; }
      if (v === "--no-force-if-includes") { forceIfIncludes = false; continue; }
      if (v === "--mirror") { mirrorFlag = true; continue; }
      if (v === "--all") { allFlag = true; continue; }
      if (v === "--branches") { branchesFlag = true; continue; }
      if (v === "--delete") { deleteFlag = true; continue; }
      if (v === "--prune") { pruneFlag = true; continue; }
      if (v === "--no-prune") { pruneFlag = false; continue; }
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
        // Short flag or bundled short flags (e.g. `-f`, `-uf`, `-fu`, `-fv`, `-d`). Stop at `o` because `-o<val>` takes a value.
        for (let j = 1; j < v.length; j += 1) {
          const flag = v[j];
          if (flag === "o") break;
          if (flag === "f") forceFlag = true;
          if (flag === "d") deleteFlag = true;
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
    bareForceWithLease,
    forceIfIncludes,
    mirrorFlag,
    allFlag,
    branchesFlag,
    deleteFlag,
    pruneFlag,
    remoteArg: explicitRepo !== null ? explicitRepo : remotePositional,
    remoteDynamic: explicitRepo !== null ? explicitRepoDynamic : remotePositionalDynamic,
    refspecs,
    forcedRefspecs,
    leaseRefs,
    leaseSpecs,
  };
}

function makeRepoRef(host, owner, repo) {
  const cleanHost = String(host ?? "").trim().toLowerCase();
  const cleanOwner = String(owner ?? "").trim();
  const cleanRepo = String(repo ?? "").trim().replace(/\.git$/iu, "");
  if (cleanHost !== "github.com" && !cleanHost.endsWith(".ghe.com")) return null;
  if (!cleanOwner || !cleanRepo || !/^[A-Za-z0-9._-]+$/u.test(cleanOwner) || !/^[A-Za-z0-9._-]+$/u.test(cleanRepo)) return null;
  const nwo = `${cleanOwner}/${cleanRepo}`;
  const repoArg = cleanHost === "github.com" ? nwo : `${cleanHost}/${nwo}`;
  return { host: cleanHost, owner: cleanOwner, repo: cleanRepo, nwo, repoArg };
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
  return makeRepoRef(host, segments[0], segments[1]);
}

function parseFullNameOnHost(host, fullName) {
  if (typeof fullName !== "string") return null;
  const segments = fullName.trim().split("/").filter(Boolean);
  if (segments.length !== 2) return null;
  return makeRepoRef(host, segments[0], segments[1]);
}

function envGet(env, name, platform) {
  if (!isRecord(env)) return "";
  if (typeof env[name] === "string") return env[name];
  if (platform !== "win32") return "";
  const lower = name.toLowerCase();
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === lower);
  return key !== undefined && typeof env[key] === "string" ? env[key] : "";
}

function envDelete(env, name, platform) {
  if (platform !== "win32") {
    delete env[name];
    return;
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) delete env[key];
  }
}

function envSet(env, name, value, platform) {
  if (platform === "win32") envDelete(env, name, platform);
  env[name] = value;
}

function envHomeDir(env, platform) {
  if (platform === "win32") {
    return envGet(env, "USERPROFILE", platform).trim() || envGet(env, "HOME", platform).trim();
  }
  return envGet(env, "HOME", platform).trim();
}

function ghConfigDir(env, homeDir, platform) {
  const explicit = envGet(env, "GH_CONFIG_DIR", platform).trim();
  if (explicit) return explicit;
  const xdg = envGet(env, "XDG_CONFIG_HOME", platform).trim();
  if (xdg) return path.join(xdg, "gh");
  if (platform === "win32") {
    const appData = envGet(env, "APPDATA", platform).trim();
    if (appData) return path.join(appData, "GitHub CLI");
  }
  return path.join(homeDir, ".config", "gh");
}

function yamlScalar(text) {
  const cleaned = text.replace(/\s+#.*$/u, "").trim();
  const quoted = /^(["'])(.*)\1$/u.exec(cleaned);
  return quoted ? quoted[2] : cleaned;
}

/** Reads only the active `user:` login for `host` from gh's `hosts.yml` (bounded local read, tokens never read). */
function readHostActiveLogin(host, env, homeDir, platform) {
  const target = host.toLowerCase();
  const hostsFile = path.join(ghConfigDir(env, homeDir, platform), "hosts.yml");
  let fd;
  let raw = null;
  try {
    fd = fs.openSync(hostsFile, "r");
    const buf = Buffer.alloc(MAX_HOSTS_BYTES);
    const bytes = fs.readSync(fd, buf, 0, MAX_HOSTS_BYTES, 0);
    raw = buf.toString("utf8", 0, bytes);
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  let inHost = false;
  let childIndent = null;
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inHost = false;
      childIndent = null;
      if (trimmed.endsWith(":")) {
        inHost = yamlScalar(trimmed.slice(0, -1)).toLowerCase() === target;
      }
      continue;
    }
    if (!inHost) continue;
    if (childIndent === null) childIndent = indent;
    if (indent !== childIndent) continue;
    const match = /^user:\s*(.+)$/u.exec(trimmed);
    if (match) return yamlScalar(match[1]);
  }
  return "";
}

function encodeCopilotAccountPart(value) {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      out += value[i];
    } else if (code >= 32 && code < 127) {
      out += `_${code.toString(16).toUpperCase().padStart(2, "0")}_`;
    } else {
      return "";
    }
  }
  return out;
}

/**
 * Resolves a host-scoped Copilot account token (`COPILOT_GH_ACCOUNT_<encoded_host>_<encoded_login>`) for `host`.
 * Uses the sole non-empty entry, or disambiguates multiple entries by `hosts.yml` active login and then `preferredLogin`.
 */
function resolveCopilotHostToken(host, preferredLogin, env, homeDir, platform) {
  if (!isRecord(env)) return "";
  const encodedHost = encodeCopilotAccountPart(host.toLowerCase());
  if (!encodedHost) return "";
  const prefix = `COPILOT_GH_ACCOUNT_${encodedHost}_`;
  const prefixLower = prefix.toLowerCase();
  const candidates = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.trim() === "") continue;
    const matchesPrefix = platform === "win32" ? key.toLowerCase().startsWith(prefixLower) : key.startsWith(prefix);
    if (!matchesPrefix) continue;
    const suffix = key.slice(prefix.length);
    if (!COPILOT_LOGIN_SUFFIX_RE.test(suffix)) continue;
    candidates.push({ suffix, value: value.trim() });
  }
  if (candidates.length === 0) return "";
  if (candidates.length === 1) return candidates[0].value;

  const loginHints = [readHostActiveLogin(host, env, homeDir, platform), preferredLogin].filter((v) => typeof v === "string" && v.trim() !== "");
  for (const login of loginHints) {
    const encodedLogin = encodeCopilotAccountPart(login.trim());
    if (!encodedLogin) continue;
    const exact = candidates.filter((c) => c.suffix === encodedLogin);
    if (exact.length === 1) return exact[0].value;
    const lowerLogin = encodedLogin.toLowerCase();
    const folded = candidates.filter((c) => c.suffix.toLowerCase() === lowerLogin);
    if (folded.length === 1) return folded[0].value;
  }
  return "";
}

function isShebangFile(filePath) {
  let fd;
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(2);
    return fs.readSync(fd, buf, 0, 2, 0) === 2 && buf[0] === 0x23 && buf[1] === 0x21;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function hasLocalGhWrapper(localBin, platform) {
  if (platform === "win32") {
    for (const name of ["gh.exe", "gh.com", "gh.cmd", "gh.bat"]) {
      try {
        if (fs.statSync(path.join(localBin, name)).isFile()) return true;
      } catch {
        // Try next candidate.
      }
    }
    return isShebangFile(path.join(localBin, "gh"));
  }
  const candidate = path.join(localBin, "gh");
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function prependLocalBinIfWrapperPresent(childEnv, homeDir, platform) {
  if (!homeDir) return;
  const localBin = path.join(homeDir, ".local", "bin");
  if (!hasLocalGhWrapper(localBin, platform)) return;
  const pathKey = platform === "win32"
    ? (Object.keys(childEnv).find((k) => k.toLowerCase() === "path") ?? "Path")
    : "PATH";
  const delim = platform === "win32" ? ";" : ":";
  const existing = typeof childEnv[pathKey] === "string" ? childEnv[pathKey] : "";
  const norm = (entry) => {
    const trimmed = entry.replace(/[\\/]+$/u, "");
    return platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };
  const targetNorm = norm(localBin);
  const rest = existing.split(delim).filter((entry) => entry !== "" && norm(entry) !== targetNorm);
  childEnv[pathKey] = [localBin, ...rest].join(delim);
}

/**
 * Prepares the child environment for probing `repo.host` with `gh`:
 * - prefers `<home>/.local/bin` on `PATH`/`Path` when an operator `gh` wrapper lives there (ahead of bundled `gh` or missing PATH entries);
 * - sets `GH_HOST` for the target host;
 * - on non-`github.com` hosts, resolves `GH_ENTERPRISE_TOKEN` / `GITHUB_ENTERPRISE_TOKEN` or `COPILOT_GH_ACCOUNT_<encoded_host>_*`
 *   (also populating `GH_TOKEN` on `*.ghe.com`, where `gh` reads `GH_TOKEN` rather than `GH_ENTERPRISE_TOKEN`), and drops mismatched
 *   `github.com` `GH_TOKEN` / `GITHUB_TOKEN` values that would otherwise trigger HTTP 401.
 */
function buildGhEnv(repo, ctx) {
  const platform = ctx.platform;
  const childEnv = { ...ctx.env };
  prependLocalBinIfWrapperPresent(childEnv, ctx.homeDir, platform);

  const host = repo.host.toLowerCase();
  const incomingHost = envGet(ctx.env, "GH_HOST", platform).trim().toLowerCase();

  if (host === "github.com") {
    if (incomingHost && incomingHost !== "github.com") {
      envSet(childEnv, "GH_HOST", "github.com", platform);
    }
    return childEnv;
  }

  envSet(childEnv, "GH_HOST", host, platform);
  const explicitEnterprise =
    envGet(ctx.env, "GH_ENTERPRISE_TOKEN", platform).trim() ||
    envGet(ctx.env, "GITHUB_ENTERPRISE_TOKEN", platform).trim();

  if (explicitEnterprise) {
    envSet(childEnv, "GH_ENTERPRISE_TOKEN", explicitEnterprise, platform);
    envDelete(childEnv, "GITHUB_TOKEN", platform);
    if (host.endsWith(".ghe.com")) {
      envSet(childEnv, "GH_TOKEN", explicitEnterprise, platform);
    } else {
      envDelete(childEnv, "GH_TOKEN", platform);
    }
    return childEnv;
  }

  const copilotToken = resolveCopilotHostToken(host, repo.owner, ctx.env, ctx.homeDir, platform);
  if (copilotToken) {
    envSet(childEnv, "GH_ENTERPRISE_TOKEN", copilotToken, platform);
    envDelete(childEnv, "GITHUB_TOKEN", platform);
    if (host.endsWith(".ghe.com")) {
      envSet(childEnv, "GH_TOKEN", copilotToken, platform);
    } else {
      envDelete(childEnv, "GH_TOKEN", platform);
    }
    return childEnv;
  }

  if (incomingHost !== host) {
    envDelete(childEnv, "GH_TOKEN", platform);
    envDelete(childEnv, "GITHUB_TOKEN", platform);
  }
  return childEnv;
}

function sanitizeGhDetail(result) {
  const rawDetail =
    result?.error?.code ||
    result?.error?.message ||
    String(result?.stderr ?? "").trim() ||
    `gh exited ${result?.status ?? "unknown"}`;
  return rawDetail
    .replace(AUTH_REQUEST_URL_RE, "<redacted-sso-url>")
    .replace(/[\r\n]+/gu, " ")
    .trim()
    .slice(0, 160);
}

function defaultSpawnGit(args, options) {
  return spawnSync("git", args, { ...options, windowsHide: true });
}

function defaultSpawnGh(args, options) {
  if (process.platform === "win32" && isRecord(options?.env)) {
    const pathKey = Object.keys(options.env).find((k) => k.toLowerCase() === "path") ?? "Path";
    for (const rawDir of String(options.env[pathKey] ?? "").split(";")) {
      const dir = rawDir.trim().replace(/^"|"$/gu, "");
      if (!dir) continue;
      for (const name of ["gh.exe", "gh.com"]) {
        const candidate = path.join(dir, name);
        try {
          if (fs.statSync(candidate).isFile()) {
            return spawnSync(candidate, args, { ...options, windowsHide: true });
          }
        } catch {
          // Try next candidate.
        }
      }
      const shCandidate = path.join(dir, "gh");
      if (isShebangFile(shCandidate)) {
        const shResult = spawnSync("sh", [shCandidate, ...args], { ...options, windowsHide: true });
        if (!shResult?.error || shResult.error.code !== "ENOENT") return shResult;
      }
    }
  }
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

/** The remote a plain `git push` of this branch goes to. */
function resolvePushRemote(inv, branch, ctx) {
  return (branch && gitText(inv, ["config", "--get", `branch.${branch}.pushRemote`], ctx)) ||
    gitText(inv, ["config", "--get", "remote.pushDefault"], ctx) ||
    (branch && gitText(inv, ["config", "--get", `branch.${branch}.remote`], ctx)) ||
    "origin";
}

/**
 * Resolves the destination repository and every destination branch targeted by a force push.
 * Any unresolvable directory, remote, or branch yields an `unknown` target so the note says what could not be looked up.
 */
function resolvePushTargets(inv, parsed, ctx) {
  const emptyResolved = (detail) => ({
    repo: null,
    remoteName: null,
    targets: [{ unknown: true, detail }],
    pushedBranches: [],
    hasUnknownPushedTarget: true,
    hasNonBranchRefspec: false,
    hasDeletionRefspec: false,
    pushDefaultMatching: false,
  });

  if (inv.cwdUnknown) {
    return emptyResolved("target repository path could not be resolved statically");
  }
  if (parsed.remoteDynamic) {
    return emptyResolved("target remote depends on a runtime shell variable");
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
    remoteName = resolvePushRemote(inv, curBranch, ctx);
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
    const leaseSpaceHint = parsed.bareForceWithLease && remoteName && remoteName.includes(":")
      ? " (git requires '=' in --force-with-lease=<branch>:<expected-sha>, not a space)"
      : "";
    return emptyResolved(
      remoteUrl
        ? `destination remote ${remoteName} does not resolve to a supported GitHub repository for PR lookup${leaseSpaceHint}`
        : `destination remote ${remoteName} URL could not be resolved${leaseSpaceHint}`,
    );
  }

  const targets = [];
  const seen = new Set();
  const pushedBranches = [];
  const pushedSeen = new Set();
  let hasUnknownPushedTarget = false;
  let hasNonBranchRefspec = false;
  let hasDeletionRefspec = false;
  let pushDefaultMatching = false;

  const addBranch = (branch, { isPushed = false, deletes = false } = {}) => {
    if (!branch) {
      targets.push({ unknown: true, detail: "destination branch could not be determined" });
      if (isPushed) hasUnknownPushedTarget = true;
      return;
    }
    if (isPushed && !pushedSeen.has(branch)) {
      pushedSeen.add(branch);
      pushedBranches.push(branch);
    }
    if (seen.has(branch)) return;
    seen.add(branch);
    targets.push({ unknown: false, branch, deletes });
  };

  const specsToCheck = parsed.globalForce ? parsed.refspecs : parsed.forcedRefspecs;

  if (specsToCheck.length > 0) {
    for (const specToken of specsToCheck) {
      if (specToken.dynamic) {
        targets.push({ unknown: true, detail: "destination refspec depends on a runtime shell variable" });
        hasUnknownPushedTarget = true;
        continue;
      }
      const raw = specToken.value.startsWith("+") ? specToken.value.slice(1) : specToken.value;
      const colon = raw.indexOf(":");
      const pushed = { isPushed: true, deletes: parsed.deleteFlag || colon === 0 };
      if (colon !== -1) {
        if (colon === 0) hasDeletionRefspec = true;
        const src = raw.slice(0, colon);
        const dst = raw.slice(colon + 1);
        if (!dst) {
          targets.push({ unknown: true, detail: `refspec ${specToken.value} has an empty destination ref` });
          hasUnknownPushedTarget = true;
        } else if (parsed.bareForceWithLease && src && src !== "HEAD" && HEX_SHA_RE.test(dst)) {
          targets.push({
            unknown: true,
            detail: `refspec ${specToken.value} after bare --force-with-lease looks like a space-separated lease (git requires '=' in --force-with-lease=<branch>:<expected-sha>)`,
          });
          hasUnknownPushedTarget = true;
        } else if (dst === "HEAD") {
          addBranch(resolveHeadPushBranch(inv, getCurBranch(), ctx), pushed);
        } else if (dst.startsWith("refs/tags/")) {
          // Tags do not host pull requests, but still mark non-branch refspec so a mixed push still gets its note.
          hasNonBranchRefspec = true;
        } else if (dst.startsWith("refs/heads/")) {
          addBranch(dst.slice("refs/heads/".length), pushed);
        } else if (dst.startsWith("refs/")) {
          targets.push({ unknown: true, detail: `destination ref ${dst} is outside refs/heads/` });
          hasUnknownPushedTarget = true;
        } else {
          addBranch(dst, pushed);
        }
      } else if (raw === "HEAD") {
        addBranch(resolveHeadPushBranch(inv, getCurBranch(), ctx), pushed);
      } else if (raw.startsWith("refs/tags/")) {
        // Tags do not host pull requests, but still mark non-branch refspec so a mixed push still gets its note.
        hasNonBranchRefspec = true;
      } else if (raw.startsWith("refs/heads/")) {
        addBranch(raw.slice("refs/heads/".length), pushed);
      } else if (raw.startsWith("refs/")) {
        targets.push({ unknown: true, detail: `destination ref ${raw} is outside refs/heads/` });
        hasUnknownPushedTarget = true;
      } else {
        addBranch(raw, pushed);
      }
    }
  } else if (parsed.allFlag || parsed.branchesFlag || parsed.mirrorFlag) {
    const branchList = gitText(inv, ["for-each-ref", "--format=%(refname:short)", "refs/heads"], ctx);
    if (!branchList) {
      targets.push({ unknown: true, detail: "local branches for --all/--branches/--mirror push could not be listed" });
      hasUnknownPushedTarget = true;
    } else {
      for (const branch of branchList.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)) {
        addBranch(branch, { isPushed: true });
      }
    }
  } else {
    const pushDefault = (gitText(inv, ["config", "--get", "push.default"], ctx) || "simple").toLowerCase();
    if (pushDefault === "matching") pushDefaultMatching = true;
    addBranch(resolveHeadPushBranch(inv, getCurBranch(), ctx), { isPushed: true });
  }

  for (const lease of parsed.leaseRefs) {
    if (lease.dynamic) {
      targets.push({ unknown: true, detail: "--force-with-lease target depends on a runtime shell variable" });
    } else {
      const normalized = lease.value.replace(/^refs\/heads\//u, "");
      if (normalized && !normalized.startsWith("refs/")) addBranch(normalized);
    }
  }

  return {
    repo,
    remoteName,
    targets,
    pushedBranches,
    hasUnknownPushedTarget,
    hasNonBranchRefspec,
    hasDeletionRefspec,
    pushDefaultMatching,
  };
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

function matchesSourceRepoPr(pr, sourceRepo, branch) {
  if (!isRecord(pr)) return false;
  const ref = typeof pr.headRefName === "string"
    ? pr.headRefName
    : (typeof pr.head?.ref === "string" ? pr.head.ref : null);
  if (ref !== null && ref !== branch) return false;
  if (typeof pr.head?.repo?.full_name === "string") {
    return pr.head.repo.full_name.toLowerCase() === sourceRepo.nwo.toLowerCase();
  }
  if (typeof pr.headRepository?.nameWithOwner === "string") {
    return pr.headRepository.nameWithOwner.toLowerCase() === sourceRepo.nwo.toLowerCase();
  }
  if (pr.isCrossRepository === true) {
    const owner = typeof pr.headRepositoryOwner?.login === "string"
      ? pr.headRepositoryOwner.login
      : (typeof pr.head?.user?.login === "string" ? pr.head.user.login : null);
    if (owner !== null && owner.toLowerCase() !== sourceRepo.owner.toLowerCase()) return false;
    if (typeof pr.headRepository?.name === "string" && pr.headRepository.name.toLowerCase() !== sourceRepo.repo.toLowerCase()) return false;
  }
  if (pr.head?.repo == null && typeof pr.head?.user?.login === "string") {
    return pr.head.user.login.toLowerCase() === sourceRepo.owner.toLowerCase();
  }
  return true;
}

/** Discovers other configured git remotes on the same GitHub host, prioritizing `upstream` and `origin`. */
function discoverLocalSameHostRemotes(inv, repo, ctx) {
  const raw = gitText(inv, ["config", "--get-regexp", "^remote\\..*\\.(push)?url$"], ctx);
  if (!raw) return { priority: [], other: [] };
  const byName = new Map();
  for (const line of raw.split(/\r?\n/u)) {
    const match = /^remote\.(.+)\.(?:push)?url\s+(.+)$/iu.exec(line.trim());
    if (!match) continue;
    const name = match[1].toLowerCase();
    const parsed = parseGitHubRemote(match[2]);
    if (!parsed || parsed.host !== repo.host) continue;
    if (parsed.nwo.toLowerCase() === repo.nwo.toLowerCase()) continue;
    const list = byName.get(name) || [];
    list.push(parsed);
    byName.set(name, list);
  }
  const seen = new Set([repo.nwo.toLowerCase()]);
  const priority = [];
  const other = [];
  const collect = (list, target) => {
    for (const candidate of list) {
      const key = candidate.nwo.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      target.push(candidate);
    }
  };
  for (const preferred of ["upstream", "origin"]) {
    if (byName.has(preferred)) collect(byName.get(preferred), priority);
  }
  for (const [name, list] of byName.entries()) {
    if (name === "upstream" || name === "origin") continue;
    collect(list, other);
  }
  return { priority, other };
}

function lookupDestinationOpenPrs(repo, branch, ghEnv, { spawnGh }) {
  const result = spawnGh(
    [
      "pr", "list",
      "--repo", repo.repoArg,
      "--head", branch,
      "--state", "open",
      "--json", "number,url,headRefName,headRefOid,headRepositoryOwner,headRepository,isCrossRepository",
    ],
    { encoding: "utf8", timeout: GH_TIMEOUT_MS, windowsHide: true, env: ghEnv },
  );
  if (!result || result.error || result.status !== 0) {
    return { state: "unknown", detail: `gh pr list failed (${sanitizeGhDetail(result)})` };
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
  const matching = parsed
    .filter((pr) => matchesSourceRepoPr(pr, repo, branch))
    .map((pr) => ({
      number: pr.number,
      url: pr.url || pr.html_url || null,
      headRefName: pr.headRefName || pr.head?.ref || branch,
      headRefOid: pr.headRefOid || pr.head?.sha || null,
      repo,
    }));
  return matching.length > 0
    ? { state: "open_pr", prs: matching }
    : { state: "no_open_pr", prs: [] };
}

function lookupUpstreamOpenPrs(upstreamRepo, sourceRepo, branch, ghEnv, { spawnGh }) {
  const headQuery = encodeURIComponent(`${sourceRepo.owner}:${branch}`);
  const endpoint = `repos/${upstreamRepo.owner}/${upstreamRepo.repo}/pulls?state=open&head=${headQuery}&per_page=100`;
  const result = spawnGh(
    ["api", "--hostname", upstreamRepo.host, endpoint],
    { encoding: "utf8", timeout: GH_TIMEOUT_MS, windowsHide: true, env: ghEnv },
  );
  if (!result || result.error || result.status !== 0) {
    return { state: "unknown", detail: `gh api failed probing upstream ${upstreamRepo.repoArg} (${sanitizeGhDetail(result)})` };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(result.stdout ?? ""));
  } catch {
    return { state: "unknown", detail: `gh api returned invalid JSON probing upstream ${upstreamRepo.repoArg}` };
  }
  if (!Array.isArray(parsed)) {
    return { state: "unknown", detail: `gh api did not return a JSON array probing upstream ${upstreamRepo.repoArg}` };
  }
  const matching = parsed
    .filter((pr) => matchesSourceRepoPr(pr, sourceRepo, branch))
    .map((pr) => ({
      number: pr.number,
      url: pr.html_url || pr.url || null,
      headRefName: pr.head?.ref || pr.headRefName || branch,
      repo: upstreamRepo,
    }));
  return matching.length > 0
    ? { state: "open_pr", prs: matching }
    : { state: "no_open_pr", prs: [] };
}

function lookupForkParentRepos(repo, ghEnv, { spawnGh }) {
  const result = spawnGh(
    ["api", "--hostname", repo.host, `repos/${repo.owner}/${repo.repo}`],
    { encoding: "utf8", timeout: GH_TIMEOUT_MS, windowsHide: true, env: ghEnv },
  );
  if (!result || result.error || result.status !== 0) {
    return { ok: false, detail: `gh api failed checking fork metadata for ${repo.repoArg} (${sanitizeGhDetail(result)})` };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(result.stdout ?? ""));
  } catch {
    return { ok: false, detail: `gh api returned invalid JSON checking fork metadata for ${repo.repoArg}` };
  }
  if (!isRecord(parsed)) {
    return { ok: false, detail: `gh api did not return repository metadata object for ${repo.repoArg}` };
  }
  if (parsed.fork !== true) return { ok: true, upstreams: [] };
  const upstreams = [];
  const seen = new Set([repo.nwo.toLowerCase()]);
  for (const fullName of [parsed.parent?.full_name, parsed.source?.full_name]) {
    const candidate = parseFullNameOnHost(repo.host, fullName);
    if (!candidate) continue;
    const key = candidate.nwo.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    upstreams.push(candidate);
  }
  return { ok: true, upstreams };
}

/**
 * Queries GitHub via `gh` for open pull requests on `(repo, branch)` and, when none exist directly on `repo`,
 * probes same-host upstream repositories (local `upstream`/`origin`/other remotes plus GitHub fork `parent`/`source`).
 * Fails closed as `unknown` on any probe error.
 */
function lookupOpenPrs(inv, repo, branch, ctx) {
  const ghEnv = buildGhEnv(repo, ctx);
  const direct = lookupDestinationOpenPrs(repo, branch, ghEnv, ctx);
  if (direct.state !== "no_open_pr") return direct;

  const probed = new Set([repo.nwo.toLowerCase()]);
  let probeCount = 0;
  const probeUpstream = (candidate) => {
    const key = candidate.nwo.toLowerCase();
    if (probed.has(key) || probeCount >= MAX_UPSTREAM_PROBES) return null;
    probed.add(key);
    probeCount += 1;
    const res = lookupUpstreamOpenPrs(candidate, repo, branch, ghEnv, ctx);
    return res.state === "no_open_pr" ? null : res;
  };

  const { priority, other } = discoverLocalSameHostRemotes(inv, repo, ctx);
  for (const candidate of priority) {
    const hit = probeUpstream(candidate);
    if (hit) return hit;
  }

  const forkMeta = lookupForkParentRepos(repo, ghEnv, ctx);
  if (!forkMeta.ok) return { state: "unknown", detail: forkMeta.detail };
  for (const candidate of forkMeta.upstreams) {
    const hit = probeUpstream(candidate);
    if (hit) return hit;
  }

  for (const candidate of other) {
    const hit = probeUpstream(candidate);
    if (hit) return hit;
  }

  return { state: "no_open_pr", prs: [] };
}

function normalizeLogin(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isProtectedBranchName(branch) {
  return typeof branch === "string" && PROTECTED_BRANCH_NAMES.has(branch.toLowerCase());
}

function shaMatchesOid(expectedSha, headRefOid) {
  if (typeof expectedSha !== "string" || typeof headRefOid !== "string") return false;
  if (!HEX_SHA_RE.test(expectedSha) || !FULL_OID_RE.test(headRefOid)) return false;
  if (expectedSha.length > headRefOid.length) return false;
  return headRefOid.toLowerCase().startsWith(expectedSha.toLowerCase());
}

/**
 * Verifies whether a `git push` invocation uses ONLY explicit `--force-with-lease=<branch>:<expected-sha>`
 * leases covering every pushed branch, with no unleased force flags (`--force`, `-f`, `+refspec`, `--mirror`,
 * `--all`, `--branches`, `--delete`, `--prune`, or bare `--force-with-lease`).
 */
function inspectLeaseShape(parsed, resolved) {
  if (parsed.forceFlag) {
    return { ok: false };
  }
  if (parsed.forcedRefspecs.length > 0) {
    return { ok: false };
  }
  if (parsed.mirrorFlag) {
    return { ok: false };
  }
  if (parsed.allFlag || parsed.branchesFlag) {
    return { ok: false };
  }
  if (parsed.deleteFlag || resolved.hasDeletionRefspec) {
    return { ok: false };
  }
  if (parsed.pruneFlag) {
    return { ok: false };
  }
  if (resolved.pushDefaultMatching) {
    return { ok: false };
  }
  if (resolved.hasNonBranchRefspec) {
    return { ok: false };
  }
  if (resolved.hasUnknownPushedTarget || resolved.pushedBranches.length === 0) {
    return { ok: false };
  }
  if (parsed.bareForceWithLease) {
    return { ok: false };
  }
  if (!parsed.forceWithLease || parsed.leaseSpecs.length === 0) {
    return { ok: false };
  }

  const leaseByBranch = new Map();
  for (const spec of parsed.leaseSpecs) {
    if (spec.dynamic) {
      return { ok: false };
    }
    if (!spec.hasColon || spec.extraColon || !spec.normalizedBranch) {
      return { ok: false };
    }
    if (!spec.expectedSha) {
      return { ok: false };
    }
    if (!HEX_SHA_RE.test(spec.expectedSha)) {
      return { ok: false };
    }
    if (leaseByBranch.has(spec.normalizedBranch)) {
      return { ok: false };
    }
    leaseByBranch.set(spec.normalizedBranch, spec.expectedSha);
  }

  const pushedSet = new Set(resolved.pushedBranches);
  for (const branch of resolved.pushedBranches) {
    if (!leaseByBranch.has(branch)) return { ok: false };
  }
  for (const leasedBranch of leaseByBranch.keys()) {
    if (!pushedSet.has(leasedBranch)) {
      return { ok: false };
    }
  }

  return { ok: true, leaseByBranch };
}

function isCommitByViewerOnly(commit, viewerLogin) {
  if (!isRecord(commit)) {
    return { ok: false, reasonKind: "verification_failed", detail: "PR commit payload is malformed" };
  }
  const shortOid = typeof commit.oid === "string" && commit.oid.length >= 7 ? commit.oid.slice(0, 12) : "unknown";

  const primaryAuthor = normalizeLogin(commit.author?.user?.login);
  if (!primaryAuthor) {
    return { ok: false, reasonKind: "shared_pr", detail: `commit ${shortOid} has an unlinked author` };
  }
  if (primaryAuthor !== viewerLogin) {
    return { ok: false, reasonKind: "shared_pr", detail: `commit ${shortOid} was authored by ${primaryAuthor}, not ${viewerLogin}` };
  }

  const authors = commit.authors;
  if (!isRecord(authors) || typeof authors.totalCount !== "number" || !Array.isArray(authors.nodes)) {
    return { ok: false, reasonKind: "verification_failed", detail: `commit ${shortOid} is missing author metadata` };
  }
  if (authors.totalCount < 1 || authors.nodes.length < authors.totalCount || authors.pageInfo?.hasNextPage === true) {
    return { ok: false, reasonKind: "shared_pr", detail: `commit ${shortOid} has incomplete or truncated author metadata` };
  }
  for (const actor of authors.nodes) {
    const login = normalizeLogin(actor?.user?.login);
    if (!login) {
      return { ok: false, reasonKind: "shared_pr", detail: `commit ${shortOid} has an unlinked co-author` };
    }
    if (login !== viewerLogin) {
      return { ok: false, reasonKind: "shared_pr", detail: `commit ${shortOid} includes author ${login}, not only ${viewerLogin}` };
    }
  }

  if (!isRecord(commit.committer)) {
    return { ok: false, reasonKind: "verification_failed", detail: `commit ${shortOid} is missing committer metadata` };
  }
  const committerLogin = normalizeLogin(commit.committer.user?.login);
  if (committerLogin === viewerLogin) return { ok: true };

  const committerEmail = typeof commit.committer.email === "string" ? commit.committer.email.trim() : "";
  const isVerifiedWebFlow =
    commit.committedViaWeb === true &&
    (committerLogin === "web-flow" || (commit.committer.user === null && GITHUB_WEB_FLOW_EMAIL_RE.test(committerEmail)));
  if (isVerifiedWebFlow) return { ok: true };

  if (committerLogin) {
    return { ok: false, reasonKind: "shared_pr", detail: `commit ${shortOid} was committed by ${committerLogin}, not ${viewerLogin}` };
  }
  return { ok: false, reasonKind: "shared_pr", detail: `commit ${shortOid} has an unlinked committer` };
}

function lookupPrRebaseEligibility(pr, branch, ghEnv, { spawnGh }) {
  const prNumber = Number(pr.number);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    return { eligible: false, reasonKind: "verification_failed", detail: "open PR number could not be verified" };
  }
  const result = spawnGh(
    [
      "api", "graphql",
      "--hostname", pr.repo.host,
      "-f", `query=${REBASE_QUEUE_PR_QUERY}`,
      "-f", `owner=${pr.repo.owner}`,
      "-f", `repo=${pr.repo.repo}`,
      "-F", `number=${prNumber}`,
    ],
    { encoding: "utf8", timeout: GH_TIMEOUT_MS, windowsHide: true, env: ghEnv },
  );
  if (!result || result.error || result.status !== 0) {
    return { eligible: false, reasonKind: "verification_failed", detail: `gh api graphql failed (${sanitizeGhDetail(result)})` };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(result.stdout ?? ""));
  } catch {
    return { eligible: false, reasonKind: "verification_failed", detail: "gh api graphql returned invalid JSON" };
  }
  if (!isRecord(parsed) || !isRecord(parsed.data)) {
    return { eligible: false, reasonKind: "verification_failed", detail: "gh api graphql response is missing data" };
  }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const firstMsg = String(parsed.errors[0]?.message ?? "GraphQL error")
      .replace(AUTH_REQUEST_URL_RE, "<redacted-sso-url>")
      .replace(/[\r\n]+/gu, " ")
      .trim()
      .slice(0, 160);
    return { eligible: false, reasonKind: "verification_failed", detail: `GraphQL returned errors (${firstMsg})` };
  }

  const viewerLogin = normalizeLogin(parsed.data.viewer?.login);
  if (!viewerLogin) {
    return { eligible: false, reasonKind: "verification_failed", detail: "authenticated GitHub login could not be verified" };
  }
  const repoNode = parsed.data.repository;
  const prNode = repoNode?.pullRequest;
  if (!isRecord(repoNode) || !isRecord(prNode)) {
    return { eligible: false, reasonKind: "verification_failed", detail: `PR #${pr.number} details could not be loaded` };
  }
  if (prNode.state !== "OPEN") {
    return { eligible: false, reasonKind: "verification_failed", detail: `PR #${pr.number} state is ${String(prNode.state ?? "unknown")}, not OPEN` };
  }
  if (typeof prNode.headRefName !== "string" || prNode.headRefName !== branch) {
    return { eligible: false, reasonKind: "verification_failed", detail: `PR #${pr.number} head branch is ${String(prNode.headRefName ?? "unknown")}, not ${branch}` };
  }

  const defaultBranch = typeof repoNode.defaultBranchRef?.name === "string" ? repoNode.defaultBranchRef.name : "";
  const baseRefName = typeof prNode.baseRefName === "string" ? prNode.baseRefName : "";
  if (isProtectedBranchName(branch) || (defaultBranch && branch === defaultBranch)) {
    return { eligible: false, reasonKind: "protected_branch", detail: `branch ${branch} is the repository's protected default branch` };
  }
  if (baseRefName && branch === baseRefName) {
    return { eligible: false, reasonKind: "protected_branch", detail: `branch ${branch} is the PR's own base branch` };
  }

  const mergeMethod = typeof prNode.mergeQueue?.configuration?.mergeMethod === "string"
    ? prNode.mergeQueue.configuration.mergeMethod.trim().toUpperCase()
    : "";
  if (prNode.isMergeQueueEnabled !== true || mergeMethod !== "REBASE") {
    const queueDetail = mergeMethod
      ? `base branch ${baseRefName || "target"} uses a ${mergeMethod.toLowerCase()} merge queue, not a rebase merge queue`
      : null;
    return { eligible: false, reasonKind: "non_rebase_queue", detail: queueDetail };
  }

  const rebaseQueue = inspectRebaseQueuePr(pr, prNode, viewerLogin);
  return rebaseQueue.eligible ? { ...rebaseQueue, baseRefName } : { ...rebaseQueue, rebases: true };
}

/** Whether this open PR on a rebase merge queue belongs to the viewer alone, so force-pushing it is a normal update. */
function inspectRebaseQueuePr(pr, prNode, viewerLogin) {
  const headRefOid = typeof prNode.headRefOid === "string" ? prNode.headRefOid.trim() : "";
  if (!FULL_OID_RE.test(headRefOid)) {
    return { eligible: false, reasonKind: "verification_failed", detail: `PR #${pr.number} head commit OID is missing or invalid` };
  }

  const prAuthor = normalizeLogin(prNode.author?.login);
  if (!prAuthor || prAuthor !== viewerLogin) {
    return {
      eligible: false,
      reasonKind: "shared_pr",
      detail: `PR #${pr.number} is authored by ${prAuthor || "an unknown user"}, not ${viewerLogin}`,
    };
  }

  const commits = prNode.commits;
  if (!isRecord(commits) || typeof commits.totalCount !== "number" || !Array.isArray(commits.nodes)) {
    return { eligible: false, reasonKind: "verification_failed", detail: `PR #${pr.number} commits could not be inspected` };
  }
  if (commits.totalCount === 0 || commits.nodes.length === 0) {
    return { eligible: false, reasonKind: "shared_pr", detail: `PR #${pr.number} has no verifiable commits` };
  }
  if (commits.pageInfo?.hasNextPage === true || commits.nodes.length < commits.totalCount) {
    return {
      eligible: false,
      reasonKind: "shared_pr",
      detail: `PR #${pr.number} has ${commits.totalCount} commits and only ${commits.nodes.length} were fetched, so other writers cannot be ruled out`,
    };
  }

  let sawHeadOid = false;
  for (const node of commits.nodes) {
    const commit = node?.commit;
    if (typeof commit?.oid === "string" && commit.oid.toLowerCase() === headRefOid.toLowerCase()) {
      sawHeadOid = true;
    }
    const check = isCommitByViewerOnly(commit, viewerLogin);
    if (!check.ok) {
      return { eligible: false, reasonKind: check.reasonKind, detail: check.detail };
    }
  }
  if (!sawHeadOid) {
    return {
      eligible: false,
      reasonKind: "verification_failed",
      detail: `PR #${pr.number} head commit ${headRefOid.slice(0, 12)} was not present in the inspected commits`,
    };
  }

  return { eligible: true, headRefOid, viewerLogin };
}

function inspectRebaseQueueEligibility(destRepo, branch, prs, ctx) {
  let sharedHeadRefOid = null;
  let sharedBaseRefName = "";
  let sharedViewerLogin = "";
  for (const pr of prs) {
    const authRepo = pr.repo.host === destRepo.host ? destRepo : pr.repo;
    const prGhEnv = buildGhEnv(authRepo, ctx);
    const check = lookupPrRebaseEligibility(pr, branch, prGhEnv, ctx);
    if (!check.eligible) return check;
    if (sharedHeadRefOid === null) {
      sharedHeadRefOid = check.headRefOid;
      sharedBaseRefName = check.baseRefName;
      sharedViewerLogin = check.viewerLogin;
    } else if (sharedHeadRefOid.toLowerCase() !== check.headRefOid.toLowerCase()) {
      return {
        eligible: false,
        reasonKind: "verification_failed",
        detail: "matching open PRs reported different head commit SHAs",
      };
    }
  }
  if (!sharedHeadRefOid) {
    return { eligible: false, reasonKind: "verification_failed", detail: "no matching open PR head commit SHA was verified" };
  }
  return { eligible: true, headRefOid: sharedHeadRefOid, baseRefName: sharedBaseRefName, viewerLogin: sharedViewerLogin };
}

function formatPrList(repo, prs) {
  return prs.map((pr) => {
    const ref = pr.repo && repo && pr.repo.repoArg !== repo.repoArg ? `${pr.repo.repoArg}#${pr.number}` : `#${pr.number}`;
    return pr.url ? `${ref} (${pr.url})` : ref;
  }).join(", ");
}

const shellWord = (text) => (/^[\w./:=@%-]+$/u.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);

/** The command that puts one branch back. GitHub keeps the old commit, so no local copy is needed. */
function undoForcePush({ repo, branch, oid, deletes }) {
  const api = `gh api ${repo.host === "github.com" ? "" : `--hostname ${repo.host} `}`;
  const sha = FULL_OID_RE.test(oid ?? "") ? oid : "OLD_SHA";
  const command = deletes
    ? `${api}--method POST repos/${repo.nwo}/git/refs -f ${shellWord(`ref=refs/heads/${branch}`)} -f sha=${sha}`
    : `${api}--method PATCH ${shellWord(`repos/${repo.nwo}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`)} -f sha=${sha} -F force=true`;
  if (sha !== "OLD_SHA") return command;
  return `${command}\n  OLD_SHA is what this prints: ${api}'repos/${repo.nwo}/activity?ref=${encodeURIComponent(`refs/heads/${branch}`).replaceAll("'", "%27")}&per_page=1' --jq '.[0].before'`;
}

const NEXT_NORMAL_PUSH =
  "Next time, a normal push keeps the history: merge the base branch, or add a commit (for a stray file, git rm --cached <path>). If the PR's merge queue rebases, it drops merge commits, so rebase on the base branch instead, and push with --force-with-lease=<branch>:<the commit you last pushed>. If that push is rejected because somebody else pushed, settle with what they pushed, as desk:git-hygiene says. Open a replacement PR only when GitHub won't let you push there.";
const NEXT_REBASE_QUEUE_PUSH =
  "Next time, add a commit and push normally (for a stray file, git rm --cached <path>). To take in the base branch, keep the PR: rebase on the base, because this PR's merge queue drops merge commits and the conflict fixes in them, and push with --force-with-lease=<branch>:<the commit you last pushed>. If somebody else is working on the branch, leave it to them. If that push is rejected because they pushed, settle with what they pushed, as desk:git-hygiene says. Open a replacement PR only when GitHub won't let you push there.";

/** A force push that is rejected if anyone else, another agent on the same account included, has pushed since `sha`. */
const leasedPush = (remote, branch, sha, source = branch) =>
  `git push --force-with-lease=${shellWord(branch)}:${sha} ${shellWord(remote)} ${shellWord(source === branch ? branch : `${source}:${branch}`)}`;

/**
 * The commit last pushed to `head` from the local `branch`, or null when another push may have come after it. Worktrees of a
 * clone share the record of pushes, so the commit must also be in the branch's own history. HEAD's history won't do: looking at
 * another agent's commit puts it there.
 */
function lastPushFromHere(inv, remote, head, branch, ctx) {
  const pushes = gitText(inv, ["reflog", "show", "--format=%H %gs", `refs/remotes/${remote}/${head}`], ctx) ?? "";
  const sha = pushes.split("\n").find((line) => line.endsWith(" update by push"))?.split(" ")[0];
  return sha && (gitText(inv, ["reflog", "show", "--format=%H", `refs/heads/${branch}`], ctx) ?? "").split("\n").includes(sha) ? sha : null;
}

/** One note for the whole push: what each branch is, what may be lost, how to put it back, and what to do next time. */
function buildForcePushNote(entries, { repo, remoteName, mirror, unchecked }) {
  const where = repo ? repo.repoArg : "a destination Desk couldn't work out";
  const lines = entries.map(({ branch, why, deletes }) => `It ${deletes ? "deletes" : "targets"} ${where}${branch ? ` branch ${branch}` : ""}, and ${why}.`);
  if (mirror) lines.push("--mirror also deletes every branch on the remote that this clone doesn't have.");
  if (unchecked.length > 0) lines.push(`Desk didn't look up the other ${unchecked.length}: ${unchecked.slice(0, 5).join(", ")}${unchecked.length > 5 ? " and more" : ""}.`);
  const undo = entries.filter((entry) => repo && entry.branch).map((entry) => undoForcePush({ repo, ...entry }));
  const next = new Set(entries.map(({ branch, leasedOid, staleLease, rebases }) => {
    if (!leasedOid) return rebases ? NEXT_REBASE_QUEUE_PUSH : NEXT_NORMAL_PUSH;
    if (staleLease) {
      return `${branch} is at ${leasedOid} on GitHub, which isn't the commit in your lease, so it may hold commits you haven't seen. Check whether the push landed or the PR merged. If the lease was stale, check who is working on it. Leave an active writer's branch alone. Otherwise, if authorized, settle with what they pushed and test the combined change before using the exact lease allowed by desk:git-hygiene. Stop and save your work separately on a second stale rejection or a permission denial.`;
    }
    const remote = remoteName || "origin";
    return `Its merge queue rebases and every commit is from your account, so a force push is a normal way to update ${branch}. Next time, name the commit you last pushed: ${leasedPush(remote, branch, "LAST_SHA_YOU_PUSHED")}\n` +
      `That's the newest "update by push" in git reflog show ${shellWord(`refs/remotes/${remote}/${branch}`)}, if git reflog show ${shellWord(branch)} lists it too. If not, another agent on your account pushed it, and the lease would overwrite their work, unless you hold the PR's claim: then start from the commit the branch was at right after you claimed, and name that one.`;
  }));
  return [
    `${FORCE_PUSH_FIRST_SENTENCE} ${lines.join(" ")}`,
    "If it went through, commits the new history leaves out are gone from the branch, other people's included, and review comments on them come loose. If it was rejected, nothing changed and there is nothing to undo.",
    ...(undo.length > 0 ? [`To put it back, first check nobody has pushed since, then run:\n${undo.join("\n")}`] : []),
    ...next,
  ].join("\n");
}

function prAllowedByEntries(allowEntries, destRepo, pr, branch) {
  const num = Number(pr.number);
  const destMatches = matchingAllowEntries(allowEntries, destRepo, branch);
  if (destMatches.some((entry) => entry.prNumber === num)) return true;
  if (pr.repo && pr.repo.repoArg !== destRepo.repoArg) {
    const prRepoMatches = matchingAllowEntries(allowEntries, pr.repo, branch);
    if (prRepoMatches.some((entry) => entry.prNumber === num)) return true;
  }
  return false;
}

/** The note for a force push that others may rely on, or null. */
function forcePushNote(inv, ctx) {
  const parsed = parsePushArgs(inv.subArgs);
  if (!parsed.isForcePush) return null;
  if (inv.subArgs.some(({ value }) => value === "--dry-run" || value === "-n")) return null;

  const resolved = resolvePushTargets(inv, parsed, ctx);
  const { repo, targets, remoteName } = resolved;
  const allowEntries = parseAllowEntries(envGet(ctx.env, "DESK_ALLOW_OPEN_PR_FORCE_PUSH", ctx.platform));
  const leaseShape = inspectLeaseShape(parsed, resolved);
  const entries = [];
  const unchecked = [];
  const started = Date.now();
  const unknown = (detail) => `Desk couldn't tell whether an open PR uses it (${detail})`;

  for (const target of targets) {
    // The hook has 10 seconds in all, and a push of many branches must not lose its note to slow lookups.
    if (target.branch && (entries.length >= MAX_FORCE_PUSH_BRANCHES || Date.now() - started > FORCE_PUSH_LOOKUP_MS)) {
      unchecked.push(target.branch);
      continue;
    }
    if (target.unknown || !repo) {
      entries.push({ why: unknown(target.detail) });
      continue;
    }
    const { branch, deletes } = target;
    const note = ({ prs, ...fields }) => entries.push({ branch, deletes, oid: prs?.[0]?.headRefOid, ...fields });
    if (matchingAllowEntries(allowEntries, repo, branch).some((entry) => entry.prNumber === null)) continue;
    if (isProtectedBranchName(branch)) {
      note({ why: "everyone who works on the repository builds on it" });
      continue;
    }
    const lookup = lookupOpenPrs(inv, repo, branch, ctx);
    if (lookup.state === "no_open_pr") continue;
    if (lookup.state !== "open_pr") {
      note({ why: unknown(lookup.detail) });
      continue;
    }
    const { prs } = lookup;
    if (prs.every((pr) => prAllowedByEntries(allowEntries, repo, pr, branch))) continue;
    const uses = `open PR ${formatPrList(repo, prs)} uses it`;
    const eligibility = inspectRebaseQueueEligibility(repo, branch, prs, ctx);
    if (!eligibility.eligible) {
      note({ prs, rebases: eligibility.rebases, why: eligibility.detail ? `${uses} (${eligibility.detail})` : uses });
      continue;
    }
    const leased = leaseShape.ok && shaMatchesOid(leaseShape.leaseByBranch.get(branch), eligibility.headRefOid);
    if (!leased) note({ why: uses, oid: eligibility.headRefOid, leasedOid: eligibility.headRefOid, staleLease: leaseShape.ok });
  }
  if (entries.length === 0 && unchecked.length === 0) return null;
  return buildForcePushNote(entries, { repo, remoteName, mirror: parsed.mirrorFlag, unchecked });
}

/** The words of a git command that aren't options, option values or redirections, and the options before them. */
function splitArgs(subArgs) {
  const opts = [];
  const words = [];
  for (let i = 0; i < subArgs.length; i += 1) {
    const { value } = subArgs[i];
    if (LEADING_REDIR_STANDALONE_RE.test(value) || MERGE_VALUE_OPTS.has(value)) i += 1;
    else if (LEADING_REDIR_ATTACHED_RE.test(value)) continue;
    else if (value.startsWith("-") && value.length > 1) opts.push(value);
    else words.push(subArgs[i]);
  }
  return { opts, words };
}

/** The remote and branch a `git merge` or `git pull` merges in, or null when it isn't one remote branch that can be read. */
function mergedRemoteBranch(inv, { branch, fetched }, ctx) {
  const { opts, words } = splitArgs(inv.subArgs);
  if (inv.cwdUnknown || opts.some((opt) => NO_MERGE_COMMIT_OPTS.has(opt)) || words.some((word) => word.dynamic)) return null;
  if (inv.subcommand === "pull") {
    const rebase = opts.findLast((opt) => /^(?:-r|--rebase(?:=.*)?|--no-rebase)$/u.test(opt));
    const rebases = rebase
      ? !/^--(?:no-rebase|rebase=false)$/u.test(rebase)
      : !/^(?:false)?$/u.test(gitText(inv, ["config", "--get", `branch.${branch}.rebase`], ctx) ??
        gitText(inv, ["config", "--get", "pull.rebase"], ctx) ?? "");
    return words.length === 2 && !rebases ? { remote: words[0].value, branch: normalizeBranchRef(words[1].value) } : null;
  }
  if (words.length !== 1) return null;
  if (words[0].value === "FETCH_HEAD") return fetched ?? null;
  const name = words[0].value.replace(/^refs\/(?:remotes|heads)\//u, "");
  const slash = name.indexOf("/");
  if (slash > 0 && gitText(inv, ["config", "--get", `remote.${name.slice(0, slash)}.url`], ctx)) {
    return { remote: name.slice(0, slash), branch: name.slice(slash + 1) };
  }
  // A local copy of the base, such as `git merge main`.
  return { remote: gitText(inv, ["config", "--get", `branch.${name}.remote`], ctx) ?? "origin", branch: name };
}

/**
 * The branch a `git switch` or `git checkout` moves to: null when it can't be read, undefined when the branch stays the same,
 * as it does for another git command or a checkout of files.
 */
function movedToBranch(inv, previous, ctx) {
  if (inv.subcommand !== "switch" && inv.subcommand !== "checkout") return undefined;
  const { opts, words } = splitArgs(inv.subArgs);
  if (words.length === 0 || inv.subArgs.some(({ value }) => value === "--")) return undefined;
  if (words[0].dynamic) return null;
  const name = words[0].value;
  if (opts.some((opt) => /^(?:-[bBcC]|--create|--force-create|--orphan)$/u.test(opt))) return name;
  if (words.length > 1) return undefined;
  if (name === "-") return previous === undefined ? gitText(inv, ["rev-parse", "--abbrev-ref", "@{-1}"], ctx) : previous;
  if (opts.some((opt) => opt === "-t" || opt === "--track")) return name.slice(name.indexOf("/") + 1);
  if (inv.subcommand === "checkout" && !gitText(inv, ["rev-parse", "--verify", "-q", `refs/heads/${name}`], ctx) &&
      gitText(inv, ["ls-files", "--", name], ctx)) return undefined;
  return name;
}

/** The remote branches a command merges into one other branch: the merges, that branch and where it is, or null. */
function findBaseMerges(command, invocations, ctx) {
  // `gh pr checkout` moves to a branch this can't name.
  if (/\bgh\b[^\n;&|]*\spr\s(?:[^\n;&|]*\s)?(?:checkout|co)\b/u.test(command)) return null;
  const places = new Map();
  let found = null;
  for (const inv of invocations) {
    const place = places.get(inv.cwd) ?? {};
    places.set(inv.cwd, place);
    const current = () => (place.branch === undefined ? gitText(inv, ["symbolic-ref", "-q", "--short", "HEAD"], ctx) : place.branch);
    const moved = movedToBranch(inv, place.previous, ctx);
    if (moved !== undefined) {
      place.previous = current();
      place.branch = moved;
    }
    if (inv.subcommand === "fetch") {
      const { words } = splitArgs(inv.subArgs);
      place.fetched = words.length === 2 ? { remote: words[0].value, branch: normalizeBranchRef(words[1].value) } : null;
    }
    if (inv.subcommand !== "merge" && inv.subcommand !== "pull") continue;
    place.branch = current();
    const merged = place.branch && mergedRemoteBranch(inv, place, ctx);
    if (!merged || merged.branch === place.branch) continue;
    found ??= { inv, branch: place.branch, remote: merged.remote, bases: [] };
    if (found.branch === place.branch && found.remote === merged.remote) found.bases.push(merged.branch);
  }
  return found;
}

/** The note when GitHub didn't say in time how the PR's merge queue merges: Desk's own lookup, to run if this merge conflicts. */
function slowQueueLookupNote(lookup) {
  return [
    "If this merge conflicts, look up how your PR's merge queue merges before you settle anything. GitHub didn't answer Desk in time, and a queue that rebases drops merge commits and the conflict fixes in them:",
    `gh ${lookup.map(shellWord).join(" ")}`,
    'REBASE on your PR: follow desk:git-hygiene ("Fix a conflict in place when the queue rebases"). Whatever names it uses, rebase on the PR\'s baseRefName in the repository the PR goes into, not its headRepository, and push to the PR\'s own branch.',
    "SQUASH, MERGE or a null mergeQueue on your PR: settle the conflict here and push normally.",
    "Your PR isn't listed: if you have one open, ask again with its own owner, repo and branch. Settle the conflict here only if you have none.",
    "An error or a null repository says nothing about the queue: ask again before you settle.",
  ].join("\n");
}

/**
 * The note for merging a PR's base branch into it when the PR's merge queue rebases, or null. Asks GitHub once. When GitHub
 * is too slow, as it often is on a busy machine, it says how to look. It says nothing when it can't tell for any
 * other reason, because merging the base is right everywhere else.
 */
function baseMergeNote({ inv, branch, remote, bases }, ctx) {
  const repo = parseGitHubRemote(gitText(inv, ["remote", "get-url", remote], ctx));
  if (!repo) return null;
  const head = resolveHeadPushBranch(inv, branch, ctx);
  const lookup = [
    "api", "graphql",
    "--hostname", repo.host,
    "-f", `query=${BASE_MERGE_QUERY}`,
    "-f", `owner=${repo.owner}`,
    "-f", `repo=${repo.repo}`,
    "-f", `branch=${head}`,
  ];
  const result = ctx.spawnGh(lookup, { encoding: "utf8", timeout: GH_TIMEOUT_MS, windowsHide: true, env: buildGhEnv(repo, ctx) });
  if (result.error?.code === "ETIMEDOUT") return slowQueueLookupNote(lookup);
  let found;
  try {
    found = JSON.parse(String(result.stdout)).data.repository;
  } catch {
    return null;
  }
  const { priority, other } = discoverLocalSameHostRemotes(inv, repo, ctx);
  const ours = new Set([repo, ...priority, ...other].map(({ nwo }) => nwo.toLowerCase()));
  for (const { nameWithOwner, pullRequests } of [found, found?.parent].filter(Boolean)) {
    const pr = pullRequests.nodes.find((node) => bases.includes(node.baseRefName) &&
      node.mergeQueue?.configuration?.mergeMethod === "REBASE" && ours.has(node.headRepository?.nameWithOwner.toLowerCase()));
    if (!pr) continue;
    const base = shellWord(`${remote}/${pr.baseRefName}`);
    const pushRemote = resolvePushRemote(inv, branch, ctx);
    const pushed = lastPushFromHere(inv, pushRemote, head, branch, ctx);
    const why = `The merge queue for ${nameWithOwner}#${pr.number} rebases, so it drops merge commits and the conflict fixes in them. A merge with no conflicts can usually stay.`;
    if (!pushed) {
      const byUrl = /[:/]/u.test(pushRemote);
      return [
        `Settle conflicts with ${pr.baseRefName} in a rebase, not in this merge. ${why} Desk can't tell that the last push of ${head} came from this branch, so a force push could overwrite another agent's work. Claim #${pr.number} and settle it in place, as desk:git-hygiene says ("Fix a conflict in place when the queue rebases"). If somebody else is on it, leave it to them. Only if GitHub won't let you push there at all, open a replacement:`,
        `git merge --abort   # discards anything settled so far\n` +
          `git fetch ${shellWord(remote)}\n` +
          (byUrl ? `git fetch ${shellWord(pushRemote)} ${shellWord(head)}\n` : pushRemote === remote ? "" : `git fetch ${shellWord(pushRemote)}\n`) +
          `git switch --no-track -c ${shellWord(`${branch}-2`)} ${base}\n` +
          `git merge --squash ${byUrl ? "FETCH_HEAD" : shellWord(`${pushRemote}/${head}`)}`,
        `Settle the conflicts and commit, then git cherry-pick any commits you hadn't pushed, except merges. Push, and open a PR that says it replaces #${pr.number}. Close #${pr.number} only if nobody is still working on it.`,
      ].join("\n");
    }
    return [
      `Settle conflicts with ${pr.baseRefName} by rebasing ${branch}, not in this merge, and keep the PR. ${why} The lease below is for your own last push. If you claimed #${pr.number} at a different commit, start from the commit recorded right after claiming and lease that commit instead. If this one conflicts:`,
      `git merge --abort   # discards anything settled so far\n` +
        `git fetch ${shellWord(remote)}\n` +
        `git rebase ${base}\n` +
        leasedPush(pushRemote, head, pushed, branch),
      `If you've already settled the conflicts, commit the merge instead of aborting it. Then, before the fetch and rebase, run:\n` +
        `git reset --soft "$(git merge-base HEAD ${base})" && git commit -m "WHAT_THE_PR_DOES"`,
      `If somebody else is working on ${head}, leave it to them. If the PR is still queued, wait until it's out and use the same lease. If the push is rejected because they pushed, settle with what they pushed, as desk:git-hygiene says ("Fix a conflict in place when the queue rebases"). Don't lease a commit whose change isn't in yours, because that overwrites their work.`,
    ].join("\n");
  }
  return null;
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function readSmall(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size <= MAX_HOSTS_BYTES ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

/** Whether a desk registry or pointer on this machine names `dir` as a desk folder: `$DESK`, `~/desk`, or a registry table cell. */
function realOrSelf(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function isKnownDeskFolder(dir, ctx) {
  const home = ctx.homeDir;
  const same = (candidate) => typeof candidate === "string" && candidate.trim() !== "" &&
    realOrSelf(path.resolve(candidate.trim().replace(/^~(?=$|[\\/])/u, home))) === dir;
  if (same(envGet(ctx.env, "DESK", ctx.platform)) || same(path.join(home, "desk")) || same(path.join(home, "worker-workspace"))) return true;
  const registries = [envGet(ctx.env, "DESK_REGISTRY", ctx.platform), readSmall(path.join(home, ".config", "desk", "registry-path")),
    path.join(dir, "_meta", "desks.md")];
  for (const file of registries) {
    if (typeof file !== "string" || file.trim() === "") continue;
    const raw = readSmall(path.resolve(file.trim().replace(/^~(?=$|[\\/])/u, home)));
    if (raw === null) continue;
    for (const line of raw.split(/\r?\n/u)) {
      if (line.trimStart().startsWith("|") && line.split("|").some((cell) => same(cell.replace(/`/gu, "")))) return true;
    }
  }
  return false;
}

/**
 * Whether this pull, rebase or stash runs in a desk's shared checkout: the main worktree of a registered desk, where other
 * sessions commit while it runs. A lane's own worktree or a private clone is left alone.
 */
function inSharedDeskCheckout(inv, ctx) {
  if (!SHARED_DESK_SUBCOMMANDS.has(inv.subcommand)) return false;
  // The note's own recovery steps, finishing a rebase and putting a stash back, get no note.
  const { opts, words } = splitArgs(inv.subArgs);
  if (inv.subcommand === "stash" && words.length > 0 && STASH_OTHER.has(words[0].value)) return false;
  if (inv.subcommand === "rebase" && opts.some((opt) => opt === "--continue" || opt === "--show-current-patch")) return false;
  const out = gitText(inv, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"], ctx);
  const [top, gitDir, commonDir] = (out ?? "").split(/\r?\n/u);
  if (!top || !gitDir || path.resolve(gitDir) !== path.resolve(commonDir ?? "")) return false;
  const dir = realOrSelf(path.resolve(top));
  if (!isDir(path.join(dir, "_meta")) || !(isDir(path.join(dir, "_archive")) || isDir(path.join(dir, "desks")))) return false;
  return isKnownDeskFolder(dir, ctx);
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

/** Stop this attempt so the agent sees the note before the command runs. Never approve another attempt. */
function formatNoteFirst(host, note, ending = HELD_FIRST_TRY) {
  const reason = `${note} ${ending}`;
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

/** A note beside a command that goes ahead. It carries no "allow", which would skip the person's own permission prompt. */
function formatNote(host, phase, note) {
  return host === "claude"
    ? { hookSpecificOutput: { hookEventName: phase === "pre" ? "PreToolUse" : "PostToolUse", additionalContext: note } }
    : { additionalContext: note };
}

/**
 * Whether this agent has been shown the note for this exact command: "first" when it hasn't (and now has), "seen" when it has,
 * "unknown" when that can't be told. The marker holds a hash, so the command itself is never written down.
 */
function noteSeen(payload, command, { env, homeDir }) {
  try {
    const session = payload.session_id ?? payload.sessionId;
    if (typeof session !== "string" || session === "") return "unknown";
    const agent = payload.agent_id ?? payload.agentId ?? "main";
    const configured = env.XDG_STATE_HOME;
    const state = configured && path.isAbsolute(configured) ? configured : path.join(homeDir, ".local", "state");
    const dir = path.join(state, "ouroboros-skills", "desk", "notes-shown");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = createHash("sha256").update(JSON.stringify([session, agent, command])).digest("hex");
    fs.closeSync(fs.openSync(path.join(dir, key), "wx", 0o600));
    return "first";
  } catch (error) {
    return error?.code === "EEXIST" ? "seen" : "unknown";
  }
}

function drainsFolder(env, homeDir) {
  const state = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(homeDir, ".local", "state");
  return path.join(state, "ouroboros-skills", "desk", "drains");
}

function shellSegments(command) {
  const segments = [];
  let tokens = [];
  let word = null;
  let quote = null;
  const endWord = () => {
    if (word !== null) tokens.push(word);
    word = null;
  };
  const endSegment = () => {
    endWord();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      word = word ?? "";
    } else if (ch === "\\" && i + 1 < command.length) {
      i += 1;
      if (command[i] !== "\n") word = (word ?? "") + command[i];
    } else if (/[;&|()`\n]/u.test(ch)) {
      endSegment();
    } else if (/\s/u.test(ch)) {
      endWord();
    } else {
      word = (word ?? "") + ch;
    }
  }
  endSegment();
  return segments;
}

function shellReadsStdin(argv) {
  let stdin = false;
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i].value;
    if (flag === "--" || flag === "-") return stdin || i === argv.length - 1;
    if (!/^-[A-Za-z]+$/u.test(flag)) return stdin;
    if (flag.includes("c")) return false;
    if (flag.includes("s")) stdin = true;
    if (flag.endsWith("o") || flag.endsWith("O")) i++;
  }
  return true;
}

// Inspect shell code, not quoted examples, comments or data passed to another program.
function claudeBashNotes(command, home, depth = 0, notes = new Set()) {
  if (depth > MAX_INLINE_DEPTH || !/\brm(?:dir)?\b|\b(?:declare|typeset|local)\s+-/u.test(command)) return notes;
  const { statements } = tokenizeStatements(command, { bashArgv: true });
  const nested = (script) => claudeBashNotes(script, home, depth + 1, notes);
  for (const { tokens, stdinHeredoc, subshell, substitutions } of statements) {
    if (subshell) nested(subshell);
    for (const sub of substitutions) nested(sub);
    const { tokens: argv, commandLookup } = unwrapPrefixes(tokens, { cwd: ".", unknown: false }, home);
    if (commandLookup) continue;
    const name = baseCommandName(argv[0]?.value);
    if (name === "rm" || name === "rmdir") {
      const scripted = depth > 0 || statements.length > 1;
      let options = true;
      for (const arg of argv.slice(1)) {
        if (options && arg.value === "--") { options = false; continue; }
        if (arg.dynamic || (scripted && (!options || !arg.value.startsWith("-") || arg.value === "-"))) {
          notes.add(REMOVAL_NOTE);
          break;
        }
      }
    } else if (name === "declare" || name === "typeset" || name === "local") {
      for (const arg of argv.slice(1)) {
        if (!/^-[A-Za-z]+$/u.test(arg.value)) break;
        if (arg.value.includes("A")) notes.add(ASSOC_ARRAY_NOTE);
      }
    }
    const inline = extractInlineShellScript(argv, { inspectDynamicPosix: true });
    if (inline && !inline.isPowerShell) nested(inline.script);
    if (stdinHeredoc && POSIX_SHELLS.has(name) && shellReadsStdin(argv)) {
      nested(stdinHeredoc.body);
    }
  }
  return notes;
}

/** The parsed watch interval in seconds: null when none is given, NaN when it can't be read (a variable), a number otherwise. */
function watchInterval(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    let value;
    if (arg === "-i" || arg === "--interval") value = args[i + 1] ?? "";
    else if (arg.startsWith("--interval=")) value = arg.slice("--interval=".length);
    else if (/^-i./u.test(arg)) value = arg.slice(2);
    else continue;
    return /^\d+$/u.test(value) ? Number(value) : Number.NaN;
  }
  return null;
}

/** True when a command starts `gh run watch` or `gh pr checks --watch` with no interval or one under the minimum. */
function hasFastGhWatch(command) {
  for (const tokens of shellSegments(command)) {
    for (let g = 0; g < tokens.length; g += 1) {
      if (!/^gh(?:\.exe)?$/iu.test(baseCommandName(tokens[g]))) continue;
      const args = tokens.slice(g + 1);
      const positionals = [];
      for (let i = 0; i < args.length && positionals.length < 2; i += 1) {
        if (args[i] === "-R" || args[i] === "--repo") i += 1;
        else if (!args[i].startsWith("-")) positionals.push(args[i]);
      }
      const watching =
        (positionals[0] === "run" && positionals[1] === "watch") ||
        (positionals[0] === "pr" && positionals[1] === "checks" && args.some((a) => a === "--watch" || a === "--watch=true"));
      if (!watching) continue;
      const interval = watchInterval(args);
      if (interval === null || interval < MIN_WATCH_INTERVAL_SECONDS) return true;
    }
  }
  return false;
}

function isCredentialFile(token) {
  if (/^[\d&]*>/u.test(token) || token.startsWith("<")) return false;
  const cleaned = token.replace(/^-[A-Za-z]+=/u, "").replace(/^-Path=?/iu, "");
  const parts = cleaned.split("/");
  const base = parts[parts.length - 1] || "";
  if (CREDENTIAL_FILE_RE.test(base)) return true;
  // The shell expands `.env*` to the real files before the reader runs.
  if (/[*?[]/u.test(base) && CREDENTIAL_GLOB_RE.test(base)) return true;
  return base.toLowerCase() === "credentials" && parts.length >= 2 && parts[parts.length - 2].toLowerCase() === ".aws";
}

/** True when a segment runs a file reader (cat, grep, sed, Get-Content and the like) on a credential file. */
function printsCredentialFile(command, isPowerShell) {
  // PowerShell paths use backslashes, which shellSegments would read as escapes.
  for (const tokens of shellSegments(isPowerShell ? command.replace(/\\/gu, "/") : command)) {
    let r = 0;
    while (r < tokens.length && (/^[A-Za-z_]\w*=/u.test(tokens[r]) || /^(?:sudo|command|exec|env)$/u.test(tokens[r]))) r += 1;
    if (r >= tokens.length) continue;
    const reader = baseCommandName(tokens[r]).replace(/\.exe$/u, "");
    if (!CREDENTIAL_READERS.has(reader)) continue;
    const args = tokens.slice(r + 1);
    // `sed -i` edits in place without printing.
    if (reader === "sed" && args.some((t) => /^-[A-Za-z]*i/u.test(t) || t.startsWith("--in-place"))) continue;
    // A search pattern or script is the first operand unless a flag (-e, -f, -Pattern) supplied it.
    let patternPending = PATTERN_READERS.has(reader);
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (/^[\d&]*>>?$/u.test(arg) || /^(?:-e|-f|--regexp|--file|-Pattern)$/iu.test(arg)) {
        if (!/^[\d&]*>>?$/u.test(arg)) patternPending = false;
        i += 1;
        continue;
      }
      if (arg.startsWith("-") && arg !== "-") continue;
      if (patternPending) {
        patternPending = false;
        continue;
      }
      if (isCredentialFile(arg)) return true;
    }
  }
  return false;
}

// Inspect only source supplied in the tool call. Never open a script, run a command or look up a Keychain.
function interpreterInput(args, heredocs, python) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i].value;
    if (args[i].outputRedirect) {
      if (OUTPUT_REDIR_STANDALONE_RE.test(arg)) i++;
      continue;
    }
    if (python ? arg === "-c" : arg === "-e" || arg === "--eval") return { source: args[i + 1]?.value };
    if (!python && arg.startsWith("--eval=")) return { source: arg.slice(7) };
    if (!python && arg === "--input-type") { i++; continue; }
    if (arg === "-") break;
    if (arg === "--") return { script: args[i + 1] };
    if (python ? /^-[BIOSsEu]+$/u.test(arg) : /^--(?:no-warnings|input-type=(?:module|commonjs))$/u.test(arg)) continue;
    return arg.startsWith("-") ? {} : { script: args[i] };
  }
  return { source: heredocs.at(-1)?.body };
}

const PYTHON_LINE = "\u0001";

// Keep quoted literals as single tokens so examples, strings and comments cannot become calls. A regular
// expression is one token too, and a quote that isn't closed on its line ends there, so neither hides the rest of a file.
function scriptTokens(source, python) {
  const pattern = python
    ? /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|\w+|\S/gu
    : /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|(?=\/)(?<=(?:^|[(,=:[!&|?{};>]|return)\s*)\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|\S/gu;
  // Python's blocks have no brackets, so mark each line that starts at the margin: it is outside any function.
  const text = python ? source.replace(/^(?=[A-Za-z_@])/gmu, PYTHON_LINE) : source;
  return (text.match(pattern) ?? []).filter((t) => python ? !t.startsWith("#") : !/^\/[/*]/u.test(t));
}

function callsNativeKeychain(tokens) {
  const items = ["SecItemCopyMatching", "SecItemAdd", "SecItemUpdate", "SecItemDelete"];
  const bound = new Set();
  const bind = (name) => items.forEach((item) => bound.add(`${name}.${item}`));
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i];
    if (word === "from" || word === "import") {
      // Consume a whole `from package.module import` prefix, even for a non-native Security double.
      if (word === "from") {
        let end = i + 1;
        while (tokens[end] === ".") end++;
        if (tokens[end] === "import") { i = end; continue; }
        while (tokens[end + 1] === ".") end += 2;
        if (tokens[end + 1] !== "import") continue;
        const native = end === i + 1 && tokens[end] === "Security";
        i = end + 1;
        if (!native) continue;
      }
      for (let j = tokens[i + 1] === "(" ? i + 2 : i + 1; j < tokens.length; j += 2) {
        const start = j;
        while (tokens[j + 1] === ".") j += 2;
        const alias = tokens[j + 1] === "as";
        const local = alias ? tokens[j + 2] : tokens[j];
        if (word === "import") {
          if (start === j && tokens[j] === "Security") bind(local);
        } else if (tokens[j] === "*") items.forEach((item) => bound.add(item));
        else if (items.includes(tokens[j])) bound.add(local);
        if (alias) j += 2;
        if (tokens[j + 1] !== ",") break;
      }
      continue;
    }
    const name = tokens[i - 1] === "." ? `${tokens[i - 2]}.${word}` : word;
    if (tokens[i + 1] === "(" && bound.has(name)) return true;
    if (tokens[i + 1] === "=" && tokens[i + 2] !== "=") {
      // A reassigned function or module can be a test double.
      bound.delete(name);
      for (const item of items) bound.delete(`${name}.${item}`);
      const loader = tokens[i + 2] === "ctypes" ? i + 4 : i + 2;
      if (tokens[loader] === "CDLL" && tokens[loader + 1] === "(" && /\/Security\.framework\/Security["']$/u.test(tokens[loader + 2])) {
        bind(name);
      }
    }
  }
  return false;
}

const HOME_FORMS = [
  /^process \. env \. HOME(?= |$)/u, /^process \. env \[ ["']HOME["'] \]/u, /^(?:os \. )?homedir \( \)/u,
  /^String \( process \. env \. HOME \)/u, /^`\$\{process\.env\.HOME\}`/u,
  /^os \. environ \[ ["']HOME["'] \]/u, /^os \. (?:environ \. (?:get|pop)|getenv) \( ["']HOME["'] (?:, ["']["'] )?\)/u,
  /^os \. path \. expanduser \( ["']~["'] \)/u, /^str \( Path \. home \( \) \)/u, /^Path \. home \( \)/u,
];
const NAME = /^[A-Za-z_$][\w$]*$/u;

const FIELD = /^["'](\w+)["']$/u;

// `a.b`, `a["b"]` or `a` from `start`: written with dots, and the index after it.
function pathAt(tokens, start) {
  if (!NAME.test(tokens[start] ?? "")) return { path: "", next: start };
  let path = tokens[start];
  let next = start + 1;
  for (;;) {
    if (tokens[next] === "." && NAME.test(tokens[next + 1] ?? "")) {
      path += `.${tokens[next + 1]}`;
      next += 2;
    } else if (tokens[next] === "[" && FIELD.test(tokens[next + 1] ?? "") && tokens[next + 2] === "]") {
      path += `.${tokens[next + 1].match(FIELD)[1]}`;
      next += 3;
    } else return { path, next };
  }
}

// What the value at `start` makes HOME: "inherited" (whatever it is by then), "real" (the one the script started with) or
// "other", which includes a name whose value this check didn't see. `real ?? ""` counts as `real`; any other operator makes a new value.
function homeValue(tokens, start, { home, saved }) {
  const text = tokens.slice(start, start + 10).join(" ");
  const inherited = HOME_FORMS.map((form) => text.match(form)?.[0]).find(Boolean);
  const user = text.match(/^os \. userInfo \( \) \. homedir(?= |$)/u)?.[0];
  let next = start + (inherited ?? user ?? "").split(" ").length;
  if (!inherited && !user && !(home && (tokens[start] === `"${home}"` || tokens[start] === `'${home}'`))) {
    const named = pathAt(tokens, start);
    if (!saved.has(named.path)) return "other";
    next = named.next;
  }
  const kind = inherited ? "inherited" : "real";
  if (tokens[next] === "!" && tokens[next + 1] !== "=") next++;
  if (/^[?|]$/u.test(tokens[next] ?? "") && tokens[next + 1] === tokens[next]) return kind;
  // Python's `real if keep else scratch`
  const inlineIf = tokens[next] === "if" && tokens[next + 1] !== "(" && tokens.slice(next, next + 12).find((token) => /^(?:else|:)$/u.test(token)) === "else";
  return /^(?:[-+*/%.[(?|&=<>]|`[\s\S]*)$/u.test(tokens[next] ?? "") || tokens[next] === "and" || inlineIf ? "other" : kind;
}

// `process.env.HOME` or `os.environ["HOME"]` ending at `i`: the index it starts at.
function homeVariableStart(tokens, i) {
  const text = tokens.slice(Math.max(0, i - 5), i + 1).join(" ");
  const match = text.match(/(?:^| )(process \. env (?:\. HOME|\[ ["']HOME["'] \])|os \. environ \[ ["']HOME["'] \])$/u);
  return match ? i + 1 - match[1].split(" ").length : -1;
}

const isProcessEnv = (tokens, start) => tokens.slice(start, start + 3).join(" ") === "process . env" && !/^[.[]$/u.test(tokens[start + 3] ?? "");

// Whether the value at `start` is a new copy of the whole environment.
function copiesEnv(tokens, start) {
  return /^(?:os \. environ \. copy \( \)|dict \( os \. environ \)|Object \. assign \( \{ \} , process \. env \))(?= |$)/u.test(tokens.slice(start, start + 12).join(" "));
}

// The index of the bracket that closes the one at `open`.
function closing(tokens, open) {
  let depth = 0;
  for (let j = open; j < tokens.length; j++) {
    if (/^[([{]$/u.test(tokens[j])) depth++;
    else if (/^[)\]}]$/u.test(tokens[j]) && --depth === 0) return j;
  }
  return tokens.length;
}

// Whether a name or field that got the first HOME can hold nothing else: it isn't also a parameter or a loop or fixture
// variable, and nothing in the script gives it another value. Without a match, the browser may get whatever that is.
function holdsOneValue(tokens, home) {
  const none = { home, saved: new Set() };
  const uses = new Map();
  const opens = [];
  const stack = [];
  tokens.forEach((token, j) => {
    opens[j] = stack.at(-1);
    if (/^[([{]$/u.test(token)) stack.push(j);
    else if (/^[)\]}]$/u.test(token)) stack.pop();
    else if (NAME.test(token)) {
      if (!uses.has(token)) uses.set(token, []);
      uses.get(token).push(j);
    }
  });
  const isValue = (start) => homeValue(tokens, start, none) !== "other" || /^(?:""|''|null|undefined|None)$/u.test(tokens[start]);
  const isObject = (start) => tokens[start] === "{" || copiesEnv(tokens, start);
  // Whether what `=` gives a name at `j` is one of the values it may have. A parameter's default is only one of its values.
  const assigned = (j, next, allowed) => {
    const open = opens[j];
    if (tokens[open] === "(" || (tokens[open] === "{" && /^(?:\(|,|const|let|var)$/u.test(tokens[open - 1]))) return false;
    return tokens[next + 1] !== ">" && allowed(next + 1);
  };
  // `let real`, `let real: string` or `let browser, real;`
  const declared = (j) => tokens[opens[j]] !== "(" &&
    (/^(?:let|var)$/u.test(tokens[j - 1]) || (tokens[j - 1] === "," && tokens[j + 1] === ";"));
  const variable = (name) => uses.get(name).every((j) => {
    const [last, next] = [tokens[j - 1], tokens[j + 1]];
    const open = opens[j];
    if (last === "." && tokens[j - 2] !== ".") return true;
    if (next === "=" && tokens[j + 2] === "=") return true;
    if (next === "=") return assigned(j, j + 1, isValue);
    if (declared(j)) return true;
    if (next === ":" && ((name === "HOME" && tokens[open] === "{") || last === "const")) return true;
    if (tokens.slice(j + 1, j + 4).join(" ") === ": str =" || /^(?:if|not)$/u.test(last)) return open === undefined;
    if (last === "=" && homeVariableStart(tokens, j - 2) >= 0) return true;
    if (tokens[open] === "(") {
      const word = tokens[open - 1];
      if (word === "if") return true;
      return (/^(?:join|resolve)$/u.test(word) || (NAME.test(word) && tokens[open - 2] === ".")) && /^[(,]$/u.test(last) && /^[,)]$/u.test(next);
    }
    if (tokens[open] !== "{") return open === undefined && next === ",";
    const value = /^["']?HOME["']?$/u.test(tokens[j - 2]) && last === ":";
    const shorthand = name === "HOME" && /^[{,]$/u.test(last) && /^[,}]$/u.test(next);
    if (!value && !shorthand) return false;
    // `env: { HOME: real }` uses it, `const { HOME: real } = process.env` saves it, and any other pattern is another variable.
    const close = tokens.indexOf("}", j);
    return /^[:=]$/u.test(tokens[open - 1]) || (tokens[close + 1] === "=" && isProcessEnv(tokens, close + 2));
  });
  // An object is only declared, copied or read by field here. Passed anywhere else, it may come back changed.
  const object = (name) => uses.get(name).every((j) => {
    if (tokens[j - 1] === ".") return tokens[j - 2] !== "." || tokens[opens[j]] === "{";
    if (tokens[j + 1] === "=") return assigned(j, j + 1, isObject);
    return declared(j) || pathAt(tokens, j).next > j + 1 || (tokens[j - 1] === "=" && tokens[j - 2] === "env");
  });
  const check = (path) => {
    const [name, ...fields] = path.split(".");
    if (!fields.length) return variable(name);
    if (!/^(?:this|self)$/u.test(name) && !object(name)) return false;
    return uses.get(name).every((j) => {
      const at = pathAt(tokens, j);
      return at.path !== path || tokens[j - 1] === "." || tokens[at.next] !== "=" || assigned(j, at.next, isValue);
    });
  };
  const answers = new Map();
  return (path) => {
    if (!answers.has(path)) answers.set(path, check(path));
    return answers.get(path);
  };
}

// Follows the `=` at `i`: which names and fields hold the first HOME from here on.
function saveHome(tokens, i, names, changed, oneValue) {
  const { saved } = names;
  const keep = (path, real) => (real && !changed && oneValue(path) ? saved.add(path) : saved.delete(path));
  if (tokens[i - 1] === "}" && isProcessEnv(tokens, i + 1)) {
    const pattern = tokens.slice(tokens.lastIndexOf("{", i), i);
    const at = pattern.indexOf("HOME");
    if (at > 0) keep(pattern[at + 1] === ":" ? pattern[at + 2] : "HOME", true);
    return;
  }
  let end = i - 1;
  // `const real: string | undefined = process.env.HOME`
  if (/^(?:string|str|undefined)$/u.test(tokens[end])) while (/^(?:string|str|undefined|\||:)$/u.test(tokens[end])) end--;
  // Python's `real, port = os.environ["HOME"], 1`
  while (tokens[i + 1] === "os" && tokens[end - 1] === "," && NAME.test(tokens[end - 2])) end -= 2;
  let start = end;
  for (;;) {
    if (tokens[start] === "]" && FIELD.test(tokens[start - 1]) && tokens[start - 2] === "[") start -= 3;
    else if (tokens[start - 1] === ".") start -= 2;
    else break;
  }
  const { path } = pathAt(tokens, start);
  if (!path) return;
  keep(path, homeValue(tokens, i + 1, names) !== "other");
  saved.delete(`${path}.HOME`);
  if (copiesEnv(tokens, i + 1)) keep(`${path}.HOME`, true);
  if (tokens[i + 1] !== "{") return;
  const fields = new Map();
  const close = closing(tokens, i + 1);
  for (let j = i + 2; j < close; j++) {
    if (/^[([{]$/u.test(tokens[j])) j = closing(tokens, j);
    else if (tokens[j - 1] === "." && isProcessEnv(tokens, j)) fields.set("HOME", true);
    // Any other `...options` may replace what came before it.
    else if (tokens[j - 1] === "." && tokens[j - 2] === "." && tokens[j] !== ".") fields.clear();
    else if (tokens[j + 1] === ":" && NAME.test(tokens[j])) fields.set(tokens[j], homeValue(tokens, j + 2, names) !== "other");
  }
  for (const [field, real] of fields) keep(`${path}.${field}`, real);
}

// What `process.env = …` leaves HOME as.
function replacedHome(tokens, start, names, own) {
  if (tokens[start] !== "{") return false;
  let override = false;
  for (let j = start + 1; j < tokens.length && tokens[j] !== "}"; j++) {
    if (tokens[j - 1] === "." && isProcessEnv(tokens, j)) override = own.override;
    else if (tokens[j] === "HOME" && tokens[j + 1] === ":") {
      const value = homeValue(tokens, j + 2, names);
      override = value === "inherited" ? own.override : value === "other";
    }
  }
  return override;
}

// Whether the bracket at `i` opens `<browser>.launch(`.
function opensBrowser(tokens, i, doubles) {
  if (tokens[i] !== "(" || tokens[i - 2] !== ".") return false;
  const browser = tokens[i - 3];
  if (/^(?:chromium|firefox|webkit)$/u.test(browser)) {
    return /^(?:launch|launchPersistentContext|launch_persistent_context)$/u.test(tokens[i - 1]) && !doubles.has(browser);
  }
  if (tokens[i - 1] !== "launch") return false;
  if (browser === "puppeteer") return !doubles.has(browser);
  return /^require \( ["']puppeteer(?:-core)?["'] \)$/u.test(tokens.slice(Math.max(0, i - 6), i - 2).join(" "));
}

// The browser launches in a script that get another HOME, each as its own source.
function riskyLaunches(tokens, prefixOverride, home) {
  // Follow launch → options → env, so an app's spawn options in the same script don't count. Read from top to bottom for the
  // script's own HOME: `own` is what a browser launched here would inherit.
  const risky = [];
  const scopes = [{ kind: "script" }];
  const launches = [];
  const doubles = new Set();
  const names = { home, saved: new Set() };
  const oneValue = holdsOneValue(tokens, home);
  let own = { override: prefixOverride, script: false };
  // The first half of an `if` and `else`, and the Python function being read.
  let branch;
  let def;
  // A function may run after the launch below it, so it can add another HOME for that launch but not take one away.
  const leave = (before) => { if (before.override) own = before; };
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i];
    const scope = scopes.at(-1)?.kind;
    const launch = launches.at(-1);
    const from = homeVariableStart(tokens, i);
    if (/^del(?:ete)?$/u.test(tokens[from - 1])) own = { override: false, script: true };
    if (word === PYTHON_LINE || (word === "def" && def)) {
      if (def) leave(def);
      def = undefined;
    }
    if (word === "def") def = own;
    // What follows a fixture's `yield` runs after the test.
    if (word === "yield" && def) def = own;
    if (tokens[i + 1] === "=" && !["=", ">"].includes(tokens[i + 2]) && !/^[=!<>]$/u.test(word)) {
      if (["{", "Mock", "MagicMock"].includes(tokens[i + 2])) doubles.add(word);
      if (from >= 0) {
        const value = homeValue(tokens, i + 2, names);
        if (value !== "inherited") own = { override: value === "other", script: true };
      } else if (word === "env" && tokens[i - 1] === "." && tokens[i - 2] === "process") {
        own = { override: replacedHome(tokens, i + 2, names, own), script: true };
      } else {
        saveHome(tokens, i + 1, names, own.override, oneValue);
      }
    }
    if (opensBrowser(tokens, i, doubles)) {
      scopes.push({ kind: "launch" });
      launches.push({ start: i - 3, ...own });
    } else if (word === "{" && (scope === "options" || scope === "launch") &&
        /^(?:env|"env"|'env')$/u.test(tokens[i - 2]) && [":", "="].includes(tokens[i - 1])) {
      scopes.push({ kind: "env" });
      // A script's own HOME reaches the browser only through a copy of its environment.
      if (launch.script) launch.override = false;
    } else if (word === "{" || word === "[" || word === "(") {
      const opened = { kind: scope === "launch" && word === "{" ? "options" : "other", own, before: tokens[i - 1] };
      // What a test's clean-up or an event handler does to HOME hasn't happened by the next line.
      opened.later = word === "(" && /^(?:after|afterEach|afterAll|on|once|onTestFinished|teardown)$/u.test(tokens[i - 1]);
      if (word === "{") {
        const signature = tokens[i - 1] === ")" || (tokens[i - 2] === ":" && tokens[i - 3] === ")");
        opened.body = tokens[i - 1] === ">" || (signature && !/^(?:if|for|while|switch|catch|with|await)$/u.test(scopes.at(-1)?.closed ?? ""));
        if (branch?.depth === scopes.length) {
          opened.first = branch.own;
          branch = undefined;
        }
      }
      scopes.push(opened);
    } else if (word === "}" || word === "]" || word === ")") {
      const closed = scopes.length > 1 ? scopes.pop() : undefined;
      const outer = scopes.at(-1);
      if (word === ")") outer.closed = closed?.before;
      if (closed?.kind === "launch") {
        launches.pop();
        if (launch.override) risky.push(tokens.slice(launch.start, i).join(" "));
      } else if (closed?.later) {
        // The test or group this clean-up belongs to ends with HOME as it was.
        if ((!own.override && own !== closed.own) || closed.restores) outer.cleans = true;
        own = closed.own;
      } else if (closed?.body) {
        if (!own.override && own !== closed.own) outer.restores = true;
        if (closed.cleans) own = closed.own;
        else leave(closed.own);
      } else if (word === "}" && closed) {
        // After an `if` and `else`, HOME is another one only if both halves made it so.
        if (closed.first && !closed.first.override) own = { ...own, override: false };
        if (tokens[i + 1] === "else" && /^(?:\{|if)$/u.test(tokens[i + 2])) {
          branch = { depth: scopes.length, own };
          own = closed.own;
        }
      }
    } else if ((scope === "options" || scope === "launch") && launch.script && /^(?:env|"env"|'env')$/u.test(word) && tokens[i - 1] !== ".") {
      // An `env` made elsewhere may hold the real HOME.
      if ([",", "}"].includes(tokens[i + 1]) ||
          ([":", "="].includes(tokens[i + 1]) && !/^(?:\{|(?:process \. env|os \. environ) (?:[,})]|as(?= |$)))/u.test(tokens.slice(i + 2, i + 6).join(" ")))) {
        launch.override = false;
      }
    } else if (/^(?:process \. env|os \. environ)$/u.test(tokens.slice(i - 2, i + 1).join(" ")) && !/^[.[]$/u.test(tokens[i + 1])) {
      // `...process.env`, `...(process.env as Env)` or `**os.environ`
      const wrapped = tokens[i - 3] === "(" ? 1 : 0;
      if (scopes.at(-1 - wrapped)?.kind === "env" && [".", "*"].includes(tokens[i - 3 - wrapped])) launch.override = own.override;
    } else if (scope === "env" && /^(?:HOME|"HOME"|'HOME')$/u.test(word) && tokens[i + 1] === ":") {
      const value = homeValue(tokens, i + 2, names);
      launch.override = value === "inherited" ? own.override : value !== "real";
    } else if (scope === "env" && word === "HOME" && ["{", ","].includes(tokens[i - 1]) && [",", "}"].includes(tokens[i + 1])) {
      launch.override = !names.saved.has("HOME");
    }
  }
  return risky;
}

// Whether a script has a launch with another HOME that wasn't there, or wasn't risky, before. A second copy counts as new.
function overridesBrowserHome(tokens, prefixOverride, home, before = []) {
  const known = riskyLaunches(before, prefixOverride, home);
  return riskyLaunches(tokens, prefixOverride, home).some((launch) => {
    const at = known.indexOf(launch);
    if (at >= 0) known.splice(at, 1);
    return at < 0;
  });
}

const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|py)$/u;

function browserScriptNote(file, source, home, { prefixOverride = false, before } = {}) {
  if (typeof file !== "string" || !SCRIPT_FILE.test(file)) return;
  const python = file.endsWith(".py");
  const previous = typeof before === "string" ? scriptTokens(before, python) : [];
  if (overridesBrowserHome(scriptTokens(source, python), prefixOverride, home, previous)) return BROWSER_HOME_NOTE;
}

// Only a simple stdout redirect copies the here-document to the named script. Keep it for the next statement only.
function catScript(argv, heredocs) {
  const doc = heredocs.at(-1);
  const redirect = argv[1];
  if (!doc?.terminated || !redirect?.outputRedirect || !/^1?>(?![>&|])/u.test(redirect.value)) return;
  const attached = redirect.value.replace(/^1?>/u, "");
  if (argv.length !== (attached ? 2 : 3)) return;
  const literal = (doc.quoted || !/[$`\\]/u.test(doc.body)) && !redirect.dynamic && !argv[2]?.dynamic;
  return { file: attached || argv[2].value, source: doc.body, literal };
}

function isPluginInspection(name, argv) {
  if (!/^plugins?$/u.test(argv[1]?.value) || SAFE_PATH_TOOL_NAMES.has(name) || EXEC_COMMANDS.has(name) || EXEC_COMMAND_RE.test(name)) return false;
  return ["check", "list"].includes(argv[2]?.value) || (argv[2]?.value === "cache" && argv[3]?.value === "info");
}

function inspectMacKeychain(command, home) {
  let changedHome = false;
  let warn = false;
  let written;
  let draftNote;
  for (const { tokens, heredocs, separator } of tokenizeStatements(command, { markOutputRedirects: true }).statements) {
    const { tokens: argv, cwd, cwdUnknown } = unwrapPrefixes(tokens, { cwd: ".", unknown: false }, home);
    const name = baseCommandName(argv[0]?.value);
    const previous = written;
    written = name === "cat" ? catScript(argv, heredocs) : undefined;
    if (written) {
      draftNote ??= browserScriptNote(written.file, written.source, home);
      continue;
    }
    const assignments = name === "export" ? argv.slice(1) : tokens.slice(0, tokens.length - argv.length);
    const assignment = assignments.findLast((t) => t.value.startsWith("HOME="));
    const inherits = !assignment || (assignment.dynamic && ["HOME=$HOME", "HOME=${HOME}"].includes(assignment.value));
    const override = !inherits && assignment.value !== `HOME=${home}`;
    // Only simple shell assignments persist. Inferred state can warn, never hold a later command.
    if (name === "export" || (!argv.length && tokens.every((t) => ENV_ASSIGN_RE.test(t.value)))) {
      if (!inherits && !["|", "|&", "&"].includes(separator)) changedHome = override;
      continue;
    }
    if ((inherits ? changedHome : override) && isPluginInspection(name, argv)) warn = true;

    const python = /^python(?:\d+(?:\.\d+)*)?$/u.test(name);
    if (!python && name !== "node") continue;
    const { script, source } = interpreterInput(argv.slice(1), heredocs, python);
    if (previous?.literal && cwd === "." && !cwdUnknown && script && !script.dynamic && !script.value.startsWith("-") &&
        previous.file.endsWith(".py") === python && previous.file.replace(/^\.\//u, "") === script.value.replace(/^\.\//u, "")) {
      const noteFirst = browserScriptNote(previous.file, previous.source, home, { prefixOverride: override });
      if (noteFirst) return { noteFirst };
    }
    if (!source) continue;
    const code = scriptTokens(source, python);
    if (python && callsNativeKeychain(code.filter((token) => token !== PYTHON_LINE))) return { noteFirst: KEYCHAIN_TEST_NOTE };
    if (overridesBrowserHome(code, override, home)) return { noteFirst: BROWSER_HOME_NOTE };
  }
  return { warn, draftNote };
}

function postToolFailed(payload) {
  if (payload?.toolResult?.resultType === "failure" || payload?.toolResult?.isError === true) return true;
  if (payload?.tool_response?.is_error === true || payload?.is_error === true) return true;
  if (typeof payload?.tool_response?.exit_code === "number" && payload.tool_response.exit_code !== 0) return true;
  return false;
}

/**
 * Answers a Claude Code or Copilot CLI `PreToolUse`/`PostToolUse` payload with the notes that apply to its command (see the
 * top of this file). Returns `{}` when none does.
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
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    const homeDir = options.homeDir ?? (envHomeDir(env, platform) || os.homedir());
    const notes = [];
    let advisory = {};
    let lateBash = [];
    const answer = () => {
      if (notes.length) return formatNote(host, phase, [...notes, ...lateBash].join("\n\n"));
      if (lateBash.length) return { ...advisory, ...formatNote(host, phase, lateBash.join("\n\n")) };
      return advisory;
    };

    if (phase === "pre") {
      const replaced = replacedNote(payload, { home: drainsFolder(env, homeDir) });
      if (replaced?.hold) return formatNoteFirst(host, replaced.note, HELD);
      if (replaced) notes.push(replaced.note);
      if (/\bgh\b/iu.test(command) && hasFastGhWatch(command)) notes.push(WATCH_INTERVAL_NOTE);

      const first = [];
      if (/rc|cred|\.env/iu.test(command) && printsCredentialFile(command, isPowerShell)) first.push(CREDENTIAL_PRINT_NOTE);
      if (!isPowerShell && platform === "darwin" &&
          (command.includes("SecItem") || (command.includes("HOME") && (command.includes("launch") || command.includes("plugin"))))) {
        const { noteFirst, warn, draftNote } = inspectMacKeychain(command, options.homeDir ?? env.HOME);
        if (noteFirst) first.push(noteFirst);
        if (draftNote) notes.push(draftNote);
        if (warn && draftNote) notes.push(PLUGIN_HOME_WARNING);
        else if (warn) advisory = host === "claude" ? { systemMessage: PLUGIN_HOME_WARNING } : { type: "progress", message: PLUGIN_HOME_WARNING };
      }
      const bash = host === "claude" && !isPowerShell ? [...claudeBashNotes(command, homeDir)] : [];
      if (first.length || bash.length) {
        const seen = noteSeen(payload, command, { env, homeDir });
        if (seen === "first") {
          if (bash.length) {
            // Result notes can say a watch started or suggest running a draft now. This call did neither.
            const warnings = [...first, ...bash, ...notes].map((note) => {
              if (note === WATCH_INTERVAL_NOTE) return WATCH_INTERVAL_ADVICE;
              if (note === BROWSER_HOME_NOTE) return `Leave HOME as it is. ${BROWSER_HOME_RISK}`;
              return note;
            });
            return { ...advisory, ...formatNoteFirst(host, warnings.join(" "), BASH_FIRST_TRY) };
          }
          return formatNoteFirst(host, first.join(" "));
        }
        if (seen === "unknown") {
          if (first.length) notes.push(...first, SHOWN_LATE);
          lateBash = bash;
        }
      }
    }
    if (!/\bgit(?:\.exe)?\b/iu.test(command)) return answer();
    if (phase === "post" && postToolFailed(payload)) return {};

    const initialCwd = typeof payload.cwd === "string" && payload.cwd.trim() !== "" ? payload.cwd : process.cwd();
    const ctx = {
      env,
      platform,
      homeDir,
      spawnGit: options.spawnGit ?? defaultSpawnGit,
      spawnGh: options.spawnGh ?? defaultSpawnGh,
    };

    const invocations = extractGitInvocations(command, { isPowerShell, initialCwd, homeDir });
    if (phase === "pre") {
      const started = Date.now();
      for (const inv of invocations) {
        const pushNote = inv.subcommand === "push" ? forcePushNote(inv, ctx) : null;
        if (pushNote) notes.push(pushNote);
        if (inv.subcommand === "add" && !inv.precededByOtherCommand) {
          const warning = inspectPreAdd(inv, parseAddArgs(inv.subArgs), ctx);
          if (warning) notes.push(warning);
        }
        if (!notes.includes(SHARED_DESK_NOTE) && inSharedDeskCheckout(inv, ctx)) notes.push(SHARED_DESK_NOTE);
      }
      // Last, with one request, and only while the hook has time for it, so a slow GitHub can't lose the notes above.
      const baseMerge = Date.now() - started > FORCE_PUSH_LOOKUP_MS ? null : findBaseMerges(command, invocations, ctx);
      const mergeNote = baseMerge && baseMergeNote(baseMerge, ctx);
      if (mergeNote) notes.push(mergeNote);
      return answer();
    }

    // phase === "post": catches `git add -A` when preceded by commands in the same shell call that may have created files.
    for (let i = 0; i < invocations.length; i += 1) {
      const inv = invocations[i];
      if (inv.subcommand === "add" && inv.precededByOtherCommand) {
        const hasLaterCommit = invocations.slice(i + 1).some((later) => later.subcommand === "commit");
        const warning = inspectPostAdd(inv, parseAddArgs(inv.subArgs), hasLaterCommit, ctx);
        if (warning) notes.push(warning);
      }
    }
    return answer();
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
  SCRIPT_FILE,
  browserScriptNote,
  FORCE_PUSH_FIRST_SENTENCE,
  HELD_FIRST_TRY,
  SHOWN_LATE,
  ASSOC_ARRAY_NOTE,
  WATCH_INTERVAL_NOTE,
  CREDENTIAL_PRINT_NOTE,
  SHARED_DESK_NOTE,
};
