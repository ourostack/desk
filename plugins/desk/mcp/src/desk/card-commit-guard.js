// The desk's own git pre-commit and pre-push hooks:
//   - `pre-commit` prints a note when a commit moves a task card (live or archived) into `status: done` without a non-empty
//     `evidence:` field in frontmatter (even when Desk itself is committing), or when a hand commit changes a live task card
//     (`<track>/<slug>/task.md`, or the same under `desks/<alias>/`).
//   - `pre-push` prints a note when a push carries a commit that moves a task card into `status: done` without `evidence:`,
//     which also covers `--no-verify` commits and commits made on a clone without the pre-commit hook.
// Neither stops the commit or the push (`content-routing`, "Show, and let them choose"): the note says what the card is missing
// and the call that adds it.
//
// Why (boot acceptance round E, run 8; #2680): an agent or an out-of-band heartbeat script rewrote live cards directly on disk
// and committed or pushed them without running `task_update`'s checks (valid transitions, `done` evidence, `## Steps`
// completion, repo matching, dated progress note). Desk's own commits all go through `util/git-stage.js`'s `commitPaths`,
// which sets `DESK_TOOL_COMMIT=1` for the git call; the one hand-run commit Desk's own flows ask for (the one-time tidy,
// `migrations/02-tidy-desk.md`) sets it too.
//
// What counts as a change to a live card: a card added or modified in the commit, a type change, or a rename that also edits it
// (`R<100`). Deleting a card and a pure rename (`R100`) pass, so archiving and moving a task by `git mv` still commit by hand.
// A card that was ALREADY committed as `status: done` at HEAD (or in a parent commit, including a rename or archive move of an
// already-`done` card) passes the done-evidence check, so legacy `done` cards remain editable and archivable.
// The check reads `git diff --cached`, which is the index the commit is made from (a `git commit -- <paths>` uses a temporary
// index and git points `GIT_INDEX_FILE` at it for the hook, so the check sees exactly what would be committed).
//
// Installing. `installCardGuard` writes `pre-commit` and `pre-push` into the hooks folder git itself resolves
// (`git rev-parse --git-path hooks`, so a `core.hooksPath` is respected, never replaced). A pre-existing hook that is not Desk's
// is renamed to `<name>.desk-chained` and Desk's hook runs it after its own note, with git's arguments (and stdin for
// `pre-push`), so nothing the desk already enforced is lost. If another Desk hook (such as session-trailer's `pre-push`) already
// holds `<name>` and chained this hook at `<name>.desk-chained`, this hook is updated in place there instead of churning. Desk's
// hooks carry a marker line and a version: installing again with the current text changes nothing, and an older Desk hook is
// rewritten in place. Both hooks only act in a folder that looks like a desk (`_meta/` plus `_archive/` or `desks/`), so a
// shared hooks folder does not guard other repositories.
//
// Re-entry and conflicts. Each hook sets its own running env var while it runs and exits 0 when entered again, because the
// pre-commit framework moves the hook it finds to `pre-commit.legacy` and runs it from its own hook, which Desk's hook would
// chain back to. Each runs the chained hook as a child (not `exec`) and never chains a file that carries the Desk marker. While
// a merge, cherry-pick or revert is in progress (`MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`) the pre-commit hook is quiet:
// resolving a conflict in a card is a git operation, not a card write. A staged card whose frontmatter does not parse also
// passes, so a corrupted card that `task_update` cannot read can be repaired by hand.
//
// A foreign tool that rewrites a hook later (husky regenerating its hooks) is handled by the next install: the new foreign hook
// replaces the stale chained one, the old chained file is kept as `<name>.desk-chained.bak-<timestamp>`, and Desk's hook goes
// back in front. A `core.hooksPath` that points into tracked files is never modified: the install reports "tracked", installs
// the push guard in the common hooks folder, and gives the manual remedy to connect it. A failed tracking check writes nothing.
// `uninstallCardGuard` removes Desk's hooks and puts any chained hook back.

import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { DEFERRED_TOOLS_LOAD_HINT } from "../util/deferred-tools.js"
import { hookTrackingFailure, readHookTracking, writeHookAtomic } from "../util/write-hook.js"

/** The environment variable Desk's own commit path sets for the git call. */
export const TOOL_COMMIT_ENV = "DESK_TOOL_COMMIT"
/** The first marker line of the hooks Desk writes. */
export const HOOK_MARKER = "# desk-card-commit-guard"
const HOOK_VERSION = 11
export const CHAINED_NAME = "pre-commit.desk-chained"
export const PRE_PUSH_CHAINED_NAME = "pre-push.desk-chained"
/** Set by the hooks while they run; a second entry (e.g. pre-commit.legacy chaining back) exits 0 instead of looping. */
const RUNNING_ENV = "DESK_CARD_GUARD_RUNNING"
const PUSH_RUNNING_ENV = "DESK_CARD_PUSH_GUARD_RUNNING"
/** How both done notes say to add evidence, to a live card or an archived one. */
const ADD_EVIDENCE = 'Add the evidence with task_update: frontmatter: { evidence: { kind: "pr", ref: "<pull request URL>" } }. The kind can also be commit, ci_run or non_code.'
/** Beside the hook: one line naming this install's `scripts/local-recovery.js`, so the note can give a command that works when the session's Desk tools are down. */
export const RECOVERY_POINTER_NAME = "pre-commit.desk-recovery"
const RECOVERY_SCRIPT = fileURLToPath(new URL("../../scripts/local-recovery.js", import.meta.url))
/** The name the pre-commit framework gives the hook it found when it installed itself. */
const LEGACY_NAME = "pre-commit.legacy"

const GIT_TIMEOUT_MS = 5000

const AWK_PROGRAM = `
function live(p,  n, parts, q) {
  q = tolower(p)
  n = split(q, parts, "/")
  if (parts[n] != "task.md") return 0
  if (parts[1] == "desks") {
    if (n != 5) return 0
    return substr(parts[3], 1, 1) != "_" && substr(parts[3], 1, 1) != "."
  }
  if (n != 3) return 0
  return substr(parts[1], 1, 1) != "_" && substr(parts[1], 1, 1) != "."
}
{ if (live($0)) print $0 }
`

// Parses `git diff --name-status -M -z | tr '\0' '\n'` and emits 3 lines per changed task card (live or archived):
//   line 1: new card path
//   line 2: old rename/copy source path (or empty)
//   line 3: deleted live/archive counterpart path in the same diff (or empty)
const CHANGED_CARDS_AWK = `
function is_card(p,  n, parts, q, off) {
  q = tolower(p)
  n = split(q, parts, "/")
  if (parts[n] != "task.md") return 0
  off = (parts[1] == "desks") ? 2 : 0
  if (n - off == 3) return substr(parts[off + 1], 1, 1) != "_" && substr(parts[off + 1], 1, 1) != "."
  if (n - off == 4) return substr(parts[off + 1], 1, 1) != "_" && substr(parts[off + 1], 1, 1) != "." && parts[off + 2] == "_archive"
  return 0
}
function counterpart(p,  n, parts, q, qparts, off, pre) {
  q = tolower(p)
  n = split(p, parts, "/")
  split(q, qparts, "/")
  off = (qparts[1] == "desks") ? 2 : 0
  pre = (off == 2) ? (parts[1] "/" parts[2] "/") : ""
  if (n - off == 3) return pre parts[off + 1] "/_archive/" parts[off + 2] "/" parts[off + 3]
  if (n - off == 4 && qparts[off + 2] == "_archive") return pre parts[off + 1] "/" parts[off + 3] "/" parts[off + 4]
  return ""
}
BEGIN { nchg = 0 }
{
  st = $0
  if (getline p1 <= 0) exit
  kind = substr(st, 1, 1)
  if (kind == "R" || kind == "C") {
    if (getline p2 <= 0) exit
    if (kind == "R" && is_card(p1)) del[tolower(p1)] = p1
    if (is_card(p2)) { nchg++; chg_new[nchg] = p2; chg_old[nchg] = p1 }
  } else if (kind == "D") {
    if (is_card(p1)) del[tolower(p1)] = p1
  } else if (kind == "A" || kind == "M" || kind == "T") {
    if (is_card(p1)) { nchg++; chg_new[nchg] = p1; chg_old[nchg] = "" }
  }
}
END {
  for (i = 1; i <= nchg; i++) {
    cp = counterpart(chg_new[i])
    print chg_new[i]
    print (chg_old[i] != "" ? chg_old[i] : ".")
    print (cp != "" && (tolower(cp) in del) ? del[tolower(cp)] : ".")
  }
}
`

// Inspects a card's YAML frontmatter on stdin and exits:
//   0 -> status is `done` and a non-empty `evidence:` value is present
//   2 -> status is `done` and `evidence:` is missing or empty
//   1 -> status is not `done` or frontmatter is unreadable
// Tolerates CRLF, single/double quotes, inline comments, block/flow mappings, lists, and wrapped refs.
const DONE_EVIDENCE_AWK = `
BEGIN {
  sq = sprintf("%c", 39)
  dq = "\\""
  in_fm = 0; closed = 0; keys = 0
  is_done = 0
  in_ev = 0; in_ev_ref = 0; ev_ok = 0; ev_map = 0; ev_ref_ok = 0; ev_any = 0
}
function trim(s) {
  sub(/^[ \\t]+/, "", s)
  sub(/[ \\t]+$/, "", s)
  return s
}
function unquote(s,  q, i, len, ch, out) {
  s = trim(s)
  if (s == "") return ""
  q = substr(s, 1, 1)
  if (q == dq || q == sq) {
    len = length(s); out = ""
    for (i = 2; i <= len; i++) {
      ch = substr(s, i, 1)
      if (q == dq && ch == "\\\\" && i < len) { out = out substr(s, i + 1, 1); i++; continue }
      if (q == sq && ch == sq && i < len && substr(s, i + 1, 1) == sq) { out = out sq; i++; continue }
      if (ch == q) return trim(out)
      out = out ch
    }
    return trim(s)
  }
  if (q == "#") return ""
  sub(/[ \\t]+#.*$/, "", s)
  return trim(s)
}
function nonempty(v,  lv) {
  lv = tolower(v)
  return (v != "" && lv != "null" && lv != "~")
}
function split_flow(s, out,  i, len, ch, q, cur, n) {
  split("", out)
  n = 0; cur = ""; q = ""; len = length(s)
  for (i = 1; i <= len; i++) {
    ch = substr(s, i, 1)
    if (q != "") {
      if (q == dq && ch == "\\\\" && i < len) { cur = cur ch substr(s, i + 1, 1); i++; continue }
      if (q == sq && ch == sq && i < len && substr(s, i + 1, 1) == sq) { cur = cur sq sq; i++; continue }
      if (ch == q) q = ""
      cur = cur ch
    } else if (ch == dq || ch == sq) {
      q = ch; cur = cur ch
    } else if (ch == ",") {
      n++; out[n] = cur; cur = ""
    } else {
      cur = cur ch
    }
  }
  if (cur != "") { n++; out[n] = cur }
  return n
}
function strip_flow_comment(s, close_ch,  i, len, ch, q, end_pos) {
  q = ""; end_pos = 0; len = length(s)
  for (i = 1; i <= len; i++) {
    ch = substr(s, i, 1)
    if (q != "") {
      if (q == dq && ch == "\\\\" && i < len) { i++; continue }
      if (q == sq && ch == sq && i < len && substr(s, i + 1, 1) == sq) { i++; continue }
      if (ch == q) q = ""
    } else if (ch == dq || ch == sq) {
      q = ch
    } else if (ch == close_ch) {
      end_pos = i
    }
  }
  return end_pos > 1 ? substr(s, 2, end_pos - 2) : ""
}
function check_flow_map(s,  body, items, n, i, pair, colon, k, v, has_kr, ref_ok, any_ok) {
  body = trim(strip_flow_comment(s, "}"))
  if (body == "") return 0
  n = split_flow(body, items)
  has_kr = 0; ref_ok = 0; any_ok = 0
  for (i = 1; i <= n; i++) {
    pair = items[i]
    colon = index(pair, ":")
    if (colon == 0) continue
    k = tolower(unquote(substr(pair, 1, colon - 1)))
    v = unquote(substr(pair, colon + 1))
    if (k == "kind" || k == "ref") has_kr = 1
    if (k == "ref" && nonempty(v)) ref_ok = 1
    if (nonempty(v)) any_ok = 1
  }
  return has_kr ? ref_ok : any_ok
}
function check_flow_list(s,  body, items, n, i) {
  body = trim(strip_flow_comment(s, "]"))
  if (body == "") return 0
  n = split_flow(body, items)
  for (i = 1; i <= n; i++) if (nonempty(unquote(items[i]))) return 1
  return 0
}
{
  sub(/\\r$/, "")
  if (NR == 1) {
    if ($0 !~ /^---[ \\t]*$/) exit 1
    in_fm = 1
    next
  }
  if (!in_fm) exit
  if ($0 ~ /^---[ \\t]*$/) {
    closed = 1
    in_fm = 0
    exit
  }
  if ($0 ~ /^[A-Za-z_][A-Za-z0-9_-]*:([ \\t]|$)/) {
    in_ev = 0; in_ev_ref = 0
    keys++
    colon = index($0, ":")
    k = substr($0, 1, colon - 1)
    rest = trim(substr($0, colon + 1))
    if (k == "status") {
      is_done = (unquote(rest) == "done") ? 1 : 0
    } else if (k == "evidence") {
      ev_ok = 0; ev_map = 0; ev_ref_ok = 0; ev_any = 0
      if (rest == "" || substr(rest, 1, 1) == "#") {
        in_ev = 1
      } else if (substr(rest, 1, 1) == "{") {
        if (check_flow_map(rest)) ev_ok = 1
      } else if (substr(rest, 1, 1) == "[") {
        if (check_flow_list(rest)) ev_ok = 1
      } else if (nonempty(unquote(rest))) {
        ev_ok = 1
      }
    }
    next
  }
  if (in_ev) {
    if ($0 ~ /^[ \\t]*$/ || $0 ~ /^[ \\t]*#/) next
    if ($0 ~ /^[ \\t]+[A-Za-z_][A-Za-z0-9_-]*:([ \\t]|$)/) {
      in_ev_ref = 0
      colon = index($0, ":")
      sk = trim(substr($0, 1, colon - 1))
      srest = trim(substr($0, colon + 1))
      sv = unquote(srest)
      if (sk == "kind" || sk == "ref") ev_map = 1
      if (sk == "ref") {
        if (nonempty(sv)) ev_ref_ok = 1
        else if (srest == "" || substr(srest, 1, 1) == "#") in_ev_ref = 1
      }
      if (nonempty(sv)) ev_any = 1
    } else if ($0 ~ /^[ \\t]+-[ \\t]+/) {
      in_ev_ref = 0
      sv = $0
      sub(/^[ \\t]+-[ \\t]+/, "", sv)
      if (nonempty(unquote(sv))) ev_any = 1
    } else if ($0 ~ /^[ \\t]+[^ \\t]/) {
      sv = unquote($0)
      if (in_ev_ref && nonempty(sv)) ev_ref_ok = 1
      if (nonempty(sv)) ev_any = 1
    }
  }
}
END {
  if (!closed || keys == 0 || !is_done) exit 1
  if (ev_ok || (ev_map ? ev_ref_ok : ev_any)) exit 0
  exit 2
}
`

// A staged card is "readable" when it opens with a \`---\` line, has a closing \`---\` and at least one \`key:\` line between them. Anything else is a card
// \`task_update\` cannot parse, which a human may repair by hand. Tolerates CRLF.
const STRUCTURE_AWK = `NR == 1 { if ($0 !~ /^---[ \\t\\r]*$/) exit 1; next } /^---[ \\t\\r]*$/ { if (keys > 0) ok = 1; exit } /^[A-Za-z_][A-Za-z0-9_-]*:/ { keys++ } END { exit ok ? 0 : 1 }`

const SHARED_SHELL_HELPERS = `desk_card_done_state() {
  awk '${DONE_EVIDENCE_AWK}'
}
desk_changed_cards() {
  tr '\\0' '\\n' | awk '${CHANGED_CARDS_AWK}'
}
desk_ref_was_done() {
  git show "$1:$2" 2>/dev/null | desk_card_done_state
  rc=$?
  [ "$rc" -eq 0 ] || [ "$rc" -eq 2 ]
}
desk_add_evidence() {
  echo '${ADD_EVIDENCE}'
}`

/** The `pre-commit` hook's text: a POSIX shell script with LF line endings, so it runs wherever git runs hooks (Git for Windows ships `sh`). */
export function hookScript() {
  const hint = DEFERRED_TOOLS_LOAD_HINT.replace(/'/gu, "'\\''")
  return `#!/bin/sh
${HOOK_MARKER} v${HOOK_VERSION}
# Installed by Desk (and rewritten by it when it changes). Prints a note when a commit moves a task card into status: done
# without evidence, or changes a live task card by hand. It never stops the commit. Any pre-commit hook that was here before is
# kept as ${CHAINED_NAME} and runs after it.
# To remove it, see "Removing the card guard" in the Desk README (uninstallCardGuard).
[ -n "$${RUNNING_ENV}" ] && exit 0
${RUNNING_ENV}=1
export ${RUNNING_ENV}
${SHARED_SHELL_HELPERS}
desk_card_readable() {
  awk '${STRUCTURE_AWK}'
}
desk_done_evidence_note() {
  top=$(git rev-parse --show-toplevel 2>/dev/null) || return 0
  [ -d "$top/_meta" ] || return 0
  [ -d "$top/_archive" ] || [ -d "$top/desks" ] || return 0
  gitdir=$(git rev-parse --git-dir 2>/dev/null) || return 0
  for state in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do
    [ -f "$gitdir/$state" ] && return 0
  done
  has_head=0
  git rev-parse --verify -q HEAD >/dev/null 2>&1 && has_head=1
  missing=$(git diff --cached -z -M --name-status | desk_changed_cards | while IFS= read -r card && IFS= read -r old_card && IFS= read -r del_cp; do
    [ -n "$card" ] || continue
    git show ":$card" 2>/dev/null | desk_card_done_state
    [ $? -eq 2 ] || continue
    if [ "$has_head" -eq 1 ]; then
      desk_ref_was_done HEAD "$card" && continue
      [ "$old_card" != "." ] && desk_ref_was_done HEAD "$old_card" && continue
      [ "$del_cp" != "." ] && desk_ref_was_done HEAD "$del_cp" && continue
    fi
    echo "$card"
  done)
  [ -n "$missing" ] || return 0
  {
    desk_add_evidence
    echo "This commit moves a task card to status: done without evidence:"
    echo "$missing" | sed 's/^/  /'
    if echo "$missing" | grep -qv '_archive/'; then
      echo "If the work isn't finished, call task_update with the status it is really in and a return_reason."
    fi
    echo '${hint}'
  } >&2
}
desk_card_note() {
  [ -n "$${TOOL_COMMIT_ENV}" ] && return 0
  top=$(git rev-parse --show-toplevel 2>/dev/null) || return 0
  [ -d "$top/_meta" ] || return 0
  [ -d "$top/_archive" ] || [ -d "$top/desks" ] || return 0
  gitdir=$(git rev-parse --git-dir 2>/dev/null) || return 0
  for state in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do
    [ -f "$gitdir/$state" ] && return 0
  done
  cards=$(git diff --cached -z --name-only --diff-filter=AMT -M100% | tr '\\0' '\\n' | awk '${AWK_PROGRAM}')
  [ -n "$cards" ] || return 0
  edited=$(echo "$cards" | while IFS= read -r card; do
    # The done note has already named these.
    echo "$missing" | grep -Fxq -- "$card" && continue
    if git show ":$card" 2>/dev/null | desk_card_readable; then echo "$card"; fi
  done)
  [ -n "$edited" ] || return 0
  {
    first=$(echo "$edited" | head -n 1)
    echo "Use task_update for the next change to this card; it checks the card and commits it for you."
    echo "This commit changes a task card by hand, so Desk's checks (a real status, evidence for done, finished steps, a dated log line) didn't run on it:"
    echo "$edited" | sed 's/^/  /'
    echo "Read it back, and fix anything those checks would have caught with task_update. New cards come from task_create and archiving from task_archive."
    recovery=$(cat "$(dirname "$0")/${RECOVERY_POINTER_NAME}" 2>/dev/null)
    # A pointer into a source mirror has no bootstrap.cjs beside its scripts folder and could never start a server.
    { [ -f "$recovery" ] && [ -f "$(dirname "$recovery")/../bootstrap.cjs" ]; } || recovery="<Desk plugin folder>/mcp/scripts/local-recovery.js"
    track=$(echo "$first" | awk -F/ '{print $(NF-2)}')
    slug=$(echo "$first" | awk -F/ '{print $(NF-1)}')
    person=""
    case "$first" in desks/*) person=" --person \\"$(echo "$first" | awk -F/ '{print $2}')\\"" ;; esac
    echo "If Desk's tools are down in this session, run the same task_update from a shell; it starts its own Desk server and prints a JSON report:"
    echo "  echo '{\\"track\\":\\"$track\\",\\"slug\\":\\"$slug\\",\\"note\\":\\"<what changed>\\"}' | node \\"$recovery\\" --root \\"$top\\"$person --operation task_update"
    echo '${hint}'
  } >&2
}
missing=""
desk_done_evidence_note
desk_card_note
chained="$(dirname "$0")/${CHAINED_NAME}"
if [ -x "$chained" ] && ! grep -q '${HOOK_MARKER}' "$chained" 2>/dev/null; then
  "$chained" "$@"
  exit $?
fi
exit 0
`
}

/** The `pre-push` hook's text: prints a note for any push containing a commit that moves a task card into `status: done` without `evidence:`. */
export function prePushHookScript() {
  return `#!/bin/sh
${HOOK_MARKER} pre-push v${HOOK_VERSION}
# Installed by Desk (and rewritten by it when it changes). Prints a note when a push carries a commit that moves a task card into
# status: done without evidence. It never stops the push. Any pre-push hook that was here before is kept as ${PRE_PUSH_CHAINED_NAME} and runs after it.
# To remove it, see "Removing the card guard" in the Desk README (uninstallCardGuard).
[ -n "$${PUSH_RUNNING_ENV}" ] && exit 0
${PUSH_RUNNING_ENV}=1
export ${PUSH_RUNNING_ENV}
nl='
'
input=""
while IFS= read -r line || [ -n "$line" ]; do input="$input$line$nl"; done
${SHARED_SHELL_HELPERS}
desk_check_commit_done_evidence() {
  commit="$1"
  tip="$2"
  parent_line=$(git rev-list --parents -n 1 "$commit" 2>/dev/null) || return 0
  set -- $parent_line
  shift
  parents="$*"
  if [ -z "$parents" ]; then
    diff_cmd="root"
  else
    diff_cmd="parent"
    first_parent="$1"
  fi
  short=$(printf '%s' "$commit" | cut -c1-9)
  {
    if [ "$diff_cmd" = "root" ]; then
      git diff-tree --root -r -M --name-status -z --no-commit-id "$commit"
    else
      git diff-tree -r -M --name-status -z --no-commit-id "$first_parent" "$commit"
    fi
  } | desk_changed_cards | while IFS= read -r card && IFS= read -r old_card && IFS= read -r del_cp; do
    [ -n "$card" ] || continue
    git show "$commit:$card" 2>/dev/null | desk_card_done_state
    [ $? -eq 2 ] || continue
    was_done=0
    for parent in $parents; do
      if desk_ref_was_done "$parent" "$card" ||
         { [ "$old_card" != "." ] && desk_ref_was_done "$parent" "$old_card"; } ||
         { [ "$del_cp" != "." ] && desk_ref_was_done "$parent" "$del_cp"; }; then
        was_done=1
        break
      fi
    done
    [ "$was_done" -eq 1 ] && continue
    # A later commit in the same push may have added the evidence, reopened the card or moved it.
    git show "$tip:$card" 2>/dev/null | desk_card_done_state
    [ $? -eq 2 ] || continue
    echo "$short $card"
  done
}
desk_is_zero_sha() {
  case "$1" in
    ""|*[!0]*) return 1 ;;
    *) return 0 ;;
  esac
}
desk_done_evidence_push_note() {
  top=$(git rev-parse --show-toplevel 2>/dev/null) || return 0
  [ -d "$top/_meta" ] || return 0
  [ -d "$top/_archive" ] || [ -d "$top/desks" ] || return 0
  remote_name="\${1:-}"
  has_remote=0
  if [ -n "$remote_name" ] && git config --get "remote.$remote_name.url" >/dev/null 2>&1; then has_remote=1; fi
  bad=$(printf '%s' "$input" | while read -r _ local_sha _ remote_sha; do
    [ -n "$local_sha" ] || continue
    desk_is_zero_sha "$local_sha" && continue
    remote_exists=0
    if [ -n "$remote_sha" ] && ! desk_is_zero_sha "$remote_sha" && git cat-file -e "$remote_sha^{commit}" 2>/dev/null; then
      remote_exists=1
    fi
    if [ "$remote_exists" -eq 1 ] && [ "$has_remote" -eq 1 ]; then
      # Not only the branch's last push: a merge of main brings in cards the remote already has on main.
      commits=$(git rev-list --full-history "$local_sha" --not "$remote_sha" --remotes="$remote_name" -- ':(icase)*/task.md' 2>/dev/null)
    elif [ "$remote_exists" -eq 1 ]; then
      commits=$(git rev-list --full-history "$remote_sha..$local_sha" -- ':(icase)*/task.md' 2>/dev/null)
    elif [ "$has_remote" -eq 1 ]; then
      commits=$(git rev-list --full-history "$local_sha" --not --remotes="$remote_name" -- ':(icase)*/task.md' 2>/dev/null)
    else
      commits=$(git rev-list --full-history "$local_sha" --not --remotes -- ':(icase)*/task.md' 2>/dev/null)
    fi
    [ -n "$commits" ] || continue
    echo "$commits" | while IFS= read -r commit; do
      [ -n "$commit" ] || continue
      desk_check_commit_done_evidence "$commit" "$local_sha"
    done
  done | awk '!seen[$0]++')
  [ -n "$bad" ] || return 0
  {
    desk_add_evidence
    echo "This push carries a commit that moves a task card to status: done without evidence:"
    echo "$bad" | sed 's/^/  /'
  } >&2
}
desk_done_evidence_push_note "$@"
chained="$(dirname "$0")/${PRE_PUSH_CHAINED_NAME}"
if [ -x "$chained" ] && ! grep -q '${HOOK_MARKER}' "$chained" 2>/dev/null; then
  printf '%s' "$input" | "$chained" "$@"
  exit $?
fi
exit 0
`
}

/**
 * Whether a path relative to the desk root (either slash style) is a live task card: `<track>/<slug>/task.md`, or the same under
 * `desks/<alias>/`, with a track that is not a `_` or `.` folder. The shell hook applies the same rule to the paths of a commit.
 */
export function isLiveCardPath(relativePath) {
  const parts = String(relativePath).toLowerCase().split(/[\\/]+/u).filter((part) => part !== "" && part !== ".")
  if (parts.at(-1) !== "task.md") return false
  const inner = parts[0] === "desks" ? parts.slice(2) : parts
  return inner.length === 3 && !inner[0].startsWith("_") && !inner[0].startsWith(".")
}

/**
 * Whether a path relative to the desk root is any task card — live (`<track>/<slug>/task.md`) or archived
 * (`<track>/_archive/<slug>/task.md`), at the root or under `desks/<alias>/`. Matches `CHANGED_CARDS_AWK`.
 */
export function isCardPath(relativePath) {
  const parts = String(relativePath).toLowerCase().split(/[\\/]+/u).filter((part) => part !== "" && part !== ".")
  if (parts.at(-1) !== "task.md") return false
  const inner = parts[0] === "desks" ? parts.slice(2) : parts
  if (inner.length === 3) return !inner[0].startsWith("_") && !inner[0].startsWith(".")
  return inner.length === 4 && !inner[0].startsWith("_") && !inner[0].startsWith(".") && inner[1] === "_archive"
}

/** The live/archive counterpart path for a task card path (preserving segment spelling), or null if not a card path. */
export function cardCounterpartPath(relativePath) {
  const parts = String(relativePath).split(/[\\/]+/u).filter((part) => part !== "" && part !== ".")
  const low = parts.map((part) => part.toLowerCase())
  if (low.at(-1) !== "task.md") return null
  const off = low[0] === "desks" ? 2 : 0
  const pre = off === 2 ? `${parts[0]}/${parts[1]}/` : ""
  const count = parts.length - off
  if (count === 3 && !low[off].startsWith("_") && !low[off].startsWith(".")) {
    return `${pre}${parts[off]}/_archive/${parts[off + 1]}/${parts[off + 2]}`
  }
  if (count === 4 && !low[off].startsWith("_") && !low[off].startsWith(".") && low[off + 1] === "_archive") {
    return `${pre}${parts[off]}/${parts[off + 2]}/${parts[off + 3]}`
  }
  return null
}

function unquoteYaml(raw) {
  const s = raw.trim()
  if (s === "") return ""
  const q = s[0]
  if (q === '"' || q === "'") {
    let out = ""
    for (let i = 1; i < s.length; i += 1) {
      const ch = s[i]
      if (q === '"' && ch === "\\" && i + 1 < s.length) {
        out += s[i + 1]
        i += 1
        continue
      }
      if (q === "'" && ch === "'" && s[i + 1] === "'") {
        out += "'"
        i += 1
        continue
      }
      if (ch === q) return out.trim()
      out += ch
    }
    return s
  }
  if (q === "#") return ""
  return s.replace(/[ \t]+#.*$/u, "").trim()
}

function isNonemptyYaml(value) {
  const lower = value.toLowerCase()
  return value !== "" && lower !== "null" && lower !== "~"
}

function splitFlowYaml(text) {
  const out = []
  let cur = ""
  let quote = ""
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== "") {
      if (quote === '"' && ch === "\\" && i + 1 < text.length) {
        cur += ch + text[i + 1]
        i += 1
        continue
      }
      if (quote === "'" && ch === "'" && text[i + 1] === "'") {
        cur += "''"
        i += 1
        continue
      }
      if (ch === quote) quote = ""
      cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
    } else if (ch === ",") {
      out.push(cur)
      cur = ""
    } else {
      cur += ch
    }
  }
  if (cur !== "") out.push(cur)
  return out
}

function stripFlowOuter(text, closeCh) {
  let quote = ""
  let end = -1
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== "") {
      if (quote === '"' && ch === "\\" && i + 1 < text.length) { i += 1; continue }
      if (quote === "'" && ch === "'" && text[i + 1] === "'") { i += 1; continue }
      if (ch === quote) quote = ""
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === closeCh) end = i
  }
  return end > 0 ? text.slice(1, end).trim() : ""
}

function hasFlowMapEvidence(text) {
  const body = stripFlowOuter(text, "}")
  if (body === "") return false
  let hasKindOrRef = false
  let refOk = false
  let anyOk = false
  for (const pair of splitFlowYaml(body)) {
    const colon = pair.indexOf(":")
    if (colon === -1) continue
    const k = unquoteYaml(pair.slice(0, colon)).toLowerCase()
    const v = unquoteYaml(pair.slice(colon + 1))
    if (k === "kind" || k === "ref") hasKindOrRef = true
    if (k === "ref" && isNonemptyYaml(v)) refOk = true
    if (isNonemptyYaml(v)) anyOk = true
  }
  return hasKindOrRef ? refOk : anyOk
}

function hasFlowListEvidence(text) {
  const body = stripFlowOuter(text, "]")
  if (body === "") return false
  return splitFlowYaml(body).some((item) => isNonemptyYaml(unquoteYaml(item)))
}

/**
 * Pure-JS counterpart to `DONE_EVIDENCE_AWK`: classifies a task card's YAML frontmatter as `"done_with_evidence"`,
 * `"done_without_evidence"`, or `"not_done"` (also returned for unreadable/missing frontmatter). Used by `fast-refs.js`
 * so tool commits can skip spawning `sh` only when no card transitions into `status: done` without `evidence:`.
 */
export function cardDoneEvidenceState(text) {
  const lines = String(text).split(/\r?\n/u)
  if (!/^---[ \t]*$/u.test(lines[0])) return "not_done"
  let closed = false
  let keys = 0
  let isDone = false
  let inEv = false
  let inEvRef = false
  let evOk = false
  let evMap = false
  let evRefOk = false
  let evAny = false
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^---[ \t]*$/u.test(line)) {
      closed = true
      break
    }
    if (/^[A-Za-z_][A-Za-z0-9_-]*:(?:[ \t]|$)/u.test(line)) {
      inEv = false
      inEvRef = false
      keys += 1
      const colon = line.indexOf(":")
      const key = line.slice(0, colon)
      const rest = line.slice(colon + 1).trim()
      if (key === "status") {
        isDone = unquoteYaml(rest) === "done"
      } else if (key === "evidence") {
        evOk = false
        evMap = false
        evRefOk = false
        evAny = false
        if (rest === "" || rest.startsWith("#")) inEv = true
        else if (rest.startsWith("{")) evOk = hasFlowMapEvidence(rest)
        else if (rest.startsWith("[")) evOk = hasFlowListEvidence(rest)
        else evOk = isNonemptyYaml(unquoteYaml(rest))
      }
      continue
    }
    if (!inEv || /^[ \t]*(?:#.*)?$/u.test(line)) continue
    if (/^[ \t]+[A-Za-z_][A-Za-z0-9_-]*:(?:[ \t]|$)/u.test(line)) {
      inEvRef = false
      const colon = line.indexOf(":")
      const sk = line.slice(0, colon).trim()
      const srest = line.slice(colon + 1).trim()
      const sv = unquoteYaml(srest)
      if (sk === "kind" || sk === "ref") evMap = true
      if (sk === "ref") {
        if (isNonemptyYaml(sv)) evRefOk = true
        else if (srest === "" || srest.startsWith("#")) inEvRef = true
      }
      if (isNonemptyYaml(sv)) evAny = true
    } else if (/^[ \t]+-[ \t]+/u.test(line)) {
      inEvRef = false
      const sv = line.replace(/^[ \t]+-[ \t]+/u, "")
      if (isNonemptyYaml(unquoteYaml(sv))) evAny = true
    } else {
      const sv = unquoteYaml(line)
      if (inEvRef && isNonemptyYaml(sv)) evRefOk = true
      if (isNonemptyYaml(sv)) evAny = true
    }
  }
  if (!closed || keys === 0 || !isDone) return "not_done"
  return evOk || (evMap ? evRefOk : evAny) ? "done_with_evidence" : "done_without_evidence"
}

function git(spawnGit, root, args) {
  return spawnGit("git", ["-C", root, ...args], { windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS })
}

function real(target) {
  try {
    return realpathSync.native(target)
  } catch {
    return path.resolve(target)
  }
}

function present(file) {
  try {
    lstatSync(file)
    return true
  } catch {
    return false
  }
}

function isDeskHook(text) {
  return text.split("\n", 3).some((line) => line.startsWith(HOOK_MARKER))
}

function writeRecoveryPointer(dir) {
  const file = path.join(dir, RECOVERY_POINTER_NAME)
  try {
    if (!present(file) || readFileSync(file, "utf8") !== `${RECOVERY_SCRIPT}\n`) writeFileSync(file, `${RECOVERY_SCRIPT}\n`)
  } catch {
    // The note then names the script by its place in the plugin folder.
  }
}

function stamp() {
  return new Date().toISOString().replace(/[-:.TZ]/gu, "").slice(0, 14)
}

function installPrePushHook(dir) {
  const file = path.join(dir, "pre-push")
  const chainedFile = path.join(dir, PRE_PUSH_CHAINED_NAME)
  const wanted = prePushHookScript()
  let state = "installed"
  if (present(file)) {
    const current = readFileSync(file, "utf8")
    if (isDeskHook(current)) {
      if (current === wanted) {
        chmodSync(file, 0o755)
        return "current"
      }
      state = "updated"
    } else if (present(chainedFile) && isDeskHook(readFileSync(chainedFile, "utf8"))) {
      // Another hook (for example Desk's session-trailer pre-push) already holds `pre-push` and chains our hook here:
      // update our chained copy in place so the two installers never trade places.
      if (readFileSync(chainedFile, "utf8") === wanted) {
        chmodSync(chainedFile, 0o755)
        return "current"
      }
      writeHookAtomic(chainedFile, wanted)
      return "updated"
    } else {
      if (present(chainedFile)) renameSync(chainedFile, `${chainedFile}.bak-${stamp()}`)
      renameSync(file, chainedFile)
    }
  } else {
    mkdirSync(dir, { recursive: true })
  }
  writeHookAtomic(file, wanted)
  return state
}

function commonHooksDir(spawnGit, root, configuredDir) {
  const common = git(spawnGit, root, ["rev-parse", "--git-common-dir"])
  if (common.status !== 0 || common.error || common.signal || !common.stdout?.trim()) throw Object.assign(new Error("Run git rev-parse --git-common-dir successfully before retrying the install; Git did not say where its common hooks live, so Desk left them alone"), { code: "hooks_common_unknown" })
  const dir = path.resolve(root, common.stdout.trim(), "hooks")
  if (real(dir) === real(configuredDir)) throw Object.assign(new Error("Call prePushHookScript() from the repository-owned pre-push hook; the common hooks folder is the tracked core.hooksPath, so Desk left it alone"), { code: "hooks_common_tracked" })
  const tracked = readHookTracking(root, dir, (args) => git(spawnGit, root, args))
  const failure = hookTrackingFailure(tracked, dir)
  if (failure) throw new Error(failure)
  if (tracked.stdout.trim() !== "") throw Object.assign(new Error("Call prePushHookScript() from the repository-owned pre-push hook; the common hooks folder holds tracked files, so Desk left it alone"), { code: "hooks_common_tracked" })
  return dir
}

/**
 * Makes sure the desk at `root` has Desk's pre-commit and pre-push card-guard hooks. Returns `{ state, path?, pushPath?, chained?, reason?, remedy? }`:
 *   - "skipped": `root` is not the top of a git work tree (not a repository, or a folder inside another one), so there is nothing to guard;
 *   - "installed" / "updated" / "current": the hooks were written, rewritten (an older Desk version, CRLF line endings) or already as they should be;
 *     `chained: true` when a pre-existing pre-commit hook was moved to `pre-commit.desk-chained` (a stale chained hook is kept as a timestamped backup);
 *     "current" with `via: "legacy"` when the pre-commit framework holds Desk's pre-commit hook as `pre-commit.legacy` and runs it;
 *   - "tracked": `core.hooksPath` points at files the repository tracks; that folder was left alone. `pushPath` names the
 *     guard installed in the common hooks folder, inactive until the tracked hook calls it; `remedy` says how;
 *   - "failed": the hooks could not be written, with the reason.
 * Never throws.
 */
export function installCardGuard(root, { spawnGit = spawnSync } = {}) {
  try {
    const top = git(spawnGit, root, ["rev-parse", "--show-toplevel"])
    if (top.status !== 0) return { state: "skipped", reason: "not a git repository" }
    if (real(top.stdout.trim()) !== real(root)) return { state: "skipped", reason: "the desk is not the top of its repository" }
    const hooksPath = git(spawnGit, root, ["rev-parse", "--git-path", "hooks"])
    if (hooksPath.status !== 0 || hooksPath.stdout.trim() === "") return { state: "failed", reason: "git did not say where its hooks live" }
    const dir = path.resolve(root, hooksPath.stdout.trim())
    const file = path.join(dir, "pre-commit")
    const wanted = hookScript()
    const tracked = readHookTracking(root, dir, (args) => git(spawnGit, root, args))
    const failure = hookTrackingFailure(tracked, dir)
    if (failure) return { state: "failed", reason: failure }
    if (tracked.stdout.trim() !== "") {
      const commonDir = commonHooksDir(spawnGit, root, dir)
      installPrePushHook(commonDir)
      return {
        state: "tracked",
        path: file,
        pushPath: path.join(commonDir, "pre-push"),
        reason: `core.hooksPath (${hooksPath.stdout.trim()}) holds tracked files, so Desk left it alone`,
        remedy: 'the push guard is installed but inactive until the repository-owned pre-push calls it. After that hook reads its input, pass the same input and "$@" to "$(git rev-parse --git-common-dir)/hooks/pre-push" and preserve any failure. For hand card commit notes, call the script from hookScript() (plugins/desk/mcp/src/desk/card-commit-guard.js) in the tracked pre-commit hook',
      }
    }
    let state = "installed"
    let chained = false
    if (present(file)) {
      const current = readFileSync(file, "utf8")
      if (isDeskHook(current)) {
        if (current === wanted) {
          chmodSync(file, 0o755)
          writeRecoveryPointer(dir)
          const pushState = installPrePushHook(dir)
          return { state: pushState === "current" ? "current" : "updated", path: file }
        }
        state = "updated"
      } else {
        const legacy = path.join(dir, LEGACY_NAME)
        if (present(legacy) && isDeskHook(readFileSync(legacy, "utf8"))) {
          writeRecoveryPointer(dir)
          installPrePushHook(dir)
          return { state: "current", path: legacy, via: "legacy" }
        }
        const chainedFile = path.join(dir, CHAINED_NAME)
        if (present(chainedFile)) renameSync(chainedFile, `${chainedFile}.bak-${stamp()}`)
        renameSync(file, chainedFile)
        chained = true
      }
    } else {
      mkdirSync(dir, { recursive: true })
    }
    writeHookAtomic(file, wanted)
    writeRecoveryPointer(dir)
    installPrePushHook(dir)
    return chained ? { state, path: file, chained } : { state, path: file }
  } catch (error) {
    return { state: "failed", reason: error.message }
  }
}

/**
 * Removes Desk's pre-commit and pre-push card-guard hooks from the desk at `root`. Any chained hook goes back to its
 * original name. Returns `{ state, path? }` with state "removed", "absent" (no Desk hook there) or "failed". Never throws.
 */
export function uninstallCardGuard(root, { spawnGit = spawnSync } = {}) {
  try {
    const hooksPath = git(spawnGit, root, ["rev-parse", "--git-path", "hooks"])
    if (hooksPath.status !== 0 || hooksPath.stdout.trim() === "") return { state: "absent", reason: "not a git repository" }
    let dir = path.resolve(root, hooksPath.stdout.trim())
    const tracked = readHookTracking(root, dir, (args) => git(spawnGit, root, args))
    const failure = hookTrackingFailure(tracked, dir)
    if (failure) return { state: "failed", reason: failure }
    if (tracked.stdout.trim() !== "") dir = commonHooksDir(spawnGit, root, dir)
    const file = path.join(dir, "pre-commit")
    let removed = false
    if (present(file) && isDeskHook(readFileSync(file, "utf8"))) {
      unlinkSync(file)
      const chainedFile = path.join(dir, CHAINED_NAME)
      if (present(chainedFile)) renameSync(chainedFile, file)
      removed = true
    }
    const pushFile = path.join(dir, "pre-push")
    const pushChained = path.join(dir, PRE_PUSH_CHAINED_NAME)
    if (present(pushFile) && isDeskHook(readFileSync(pushFile, "utf8"))) {
      unlinkSync(pushFile)
      if (present(pushChained)) renameSync(pushChained, pushFile)
      removed = true
    } else if (present(pushChained) && isDeskHook(readFileSync(pushChained, "utf8"))) {
      unlinkSync(pushChained)
      removed = true
    }
    return { state: removed ? "removed" : "absent", path: file }
  } catch (error) {
    return { state: "failed", reason: error.message }
  }
}

const installed = new Set()

/**
 * `installCardGuard`, once per desk per process, for the places that run on every start (the index opening in `db/init.js`): the boot and the tidy
 * install it directly. Returns the result of the install, or null when this process already did it for `root`. A failed install is tried again next time.
 */
export function ensureCardGuard(root, options = {}) {
  if (installed.has(root)) return null
  const result = installCardGuard(root, options)
  if (result.state !== "failed") installed.add(root)
  return result
}
