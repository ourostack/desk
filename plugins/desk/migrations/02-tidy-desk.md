---
id: 02-tidy-desk
description: Tidy this session's own desk once into the organization rules (scope lines, outcome names, one task per job, no loose files, no person or catch-all tracks), then announce it in one line (2026-09-25)
safety: safe
needs_restart: false
agent_work: true
---

## Detect

```bash
# Fires when desk_doctor reports organization findings other than stale tasks in this session's own desk subtree and
# that subtree's _meta/organization.json does not record tidy_version 1. Never fires for a desk that is not a Git
# repository. On a crew desk where no person resolves it fires too, so the tidy can say so in one line.
# The driver sets DESK_PLUGIN_ROOT to the Desk plugin root that holds this file, and DESK_TOOLS_ROOT and
# DESK_TOOLS_PERSON to the root.path and write_scope.person desk_status reports, so the tidy works on the tools' desk.
# While something is in the way now, or a person said not now, it does not fire and prints `held: <reason>`, which the
# startup hooks relay.
command -v node >/dev/null 2>&1 || exit 1
[ -f "${DESK_PLUGIN_ROOT:-}/mcp/scripts/tidy-status.js" ] || exit 1
node "$DESK_PLUGIN_ROOT/mcp/scripts/tidy-status.js" --detect ${DESK_TOOLS_ROOT:+--root "$DESK_TOOLS_ROOT"} ${DESK_TOOLS_PERSON:+--person "$DESK_TOOLS_PERSON"}
```

## Safety check

```bash
# Anything that only has to wait (a merge or rebase in progress, another desk than the tools use) makes Migrate print
# one line and skip the tidy for this session; it never stops the session.
command -v git >/dev/null 2>&1 || { echo "git is required: the tidy moves files through Git so every move can be undone"; exit 1; }
exit 0
```

## Migrate

```bash
# The tidy is agent work, so this block changes no desk content. It prints this desk's findings and the steps the
# agent now performs in this session with the Desk tools, in order. When the tidy cannot run this session, it prints the one line to say instead, and no
# steps.
set -u
script="$DESK_PLUGIN_ROOT/mcp/scripts/tidy-status.js"
if ! report=$(node "$script" --report ${DESK_TOOLS_ROOT:+--root "$DESK_TOOLS_ROOT"} ${DESK_TOOLS_PERSON:+--person "$DESK_TOOLS_PERSON"}); then
  printf '%s\n' "$report"
  exit 0
fi
printf '%s\n' "$report"
flags="${DESK_TOOLS_ROOT:+ --root '$DESK_TOOLS_ROOT'}${DESK_TOOLS_PERSON:+ --person '$DESK_TOOLS_PERSON'}"
record="${DESK_TIDY_RECORD:-node '$script' --write-record$flags}"
defer="${DESK_TIDY_DEFER:-node '$script' --defer '<one-line reason>'$flags}"
# Print directly: a heredoc can block during redirection before its reader starts. The quoted argument expands
# $defer and $record, and backticks in the instructions are escaped so they stay literal. A double quote comes from
# $q, never from a backslash before a quote or a quote inside single quotes: Windows passes this block to bash on a command line, where both are garbled.
q=$(printf '\042')
printf '%s' "
Tidy this desk now, as ordinary work in this session. Do not ask first and do not wait for an answer: tidy, announce it in one line, and carry on.

Rules for every step:
- Work only inside this session's own desk, named above. A peer's crew desk is theirs: never change it.
- If the human has told you not to write in this session, skip the tidy entirely and leave everything as it is.
- If the uncommitted changes listed above are renames that already fix findings, another session is tidying this desk now: stop, change nothing and say so in one line.
- Leave alone every task and track that holds uncommitted changes listed above: another session may be working there. Name them as left alone in the announcement.
- Stage as you go, and stage only what the tidy itself changed, so your own earlier steps never look like another session's work. On a Git desk task_update, track_update and track_create commit what they write themselves, so nothing of theirs is left to stage. Right after any other change the tidy makes, such as a file you fix by hand, git add exactly that path; never git add a folder, a pattern or -A. A task card is never staged by hand: task_create, task_update and the other card tools commit the card themselves. task_update and track_update let staged changes through as this tidy's own work and refuse unstaged changes or untracked files, which belong to another session; never pass allow_dirty to get past that. Before moving a task or track, check git diff --cached --name-only -- <its path>: if it lists anything the tidy did not stage, leave that task or track alone.
- If the tidy cannot finish in this session (for example the checks in step 7 fail, or a guard refuses a git command), stop, leave what you staged as it is and say the reason in one line. The next session goes on from what it finds.
- Only if the human says not now, run: $defer
  with their reason in place of <one-line reason>. Session start then stays quiet until this desk's latest commit or its uncommitted changes differ.
- Move and rename only through Git: task_update and track_update stage a git mv, and git mv moves a loose file. An untracked loose file that is not ignored gets git add first, then git mv. Leave ignored files where they are. Never delete content.
- Never change a task's status. Stale tasks are reported only; their status belongs to the work.
- Build every new name from the outcome, 1 to 6 lowercase kebab-case words. Never copy text from an old name, and never write an old name that failed the credential or prompt check (shown as <redacted segment>, name_credential_like or name_prompt_like) anywhere: not in a card, a commit message or the announcement. Describe such a move by its new name only.
- Never rename or move a track or task folder with a raw git mv, a bare \`git add -A\` or a folder/pattern add, or by deleting \`.git/index.lock\` — all four are forbidden, whatever the reason. A track or task only ever moves through track_update or task_update (step 4's loose-file git mv is not a track or task move), with one exception: step 5 and step 6's own git mv of a track this report listed into the desk's \`_archive/\` is the one raw move a track folder ever makes, because no tool for it exists yet. If a git command is refused, it is protecting another session's work: keep that protection, make the move through track_update or task_update, and finish the rest of the tidy, naming in the report the one move still waiting.

Steps, in order:
1. Scope lines. For every track without one (track_missing_scope), write a scope line from its tasks with track_update (frontmatter.scope), in the form ${q}<what belongs>; not <what doesn't>${q}. Skip a track that step 5 or step 6 will move into _archive/ (a track_empty track, or a track_person_name or track_catch_all track whose tasks all move out): a scope line on a track that is archived next is wasted work.
2. Names. Rename every prompt-like, credential-like or badly shaped name (name_prompt_like, name_credential_like, name_shape) by the handle its finding shows: a task with task_update (handle, to_slug), a track with track_update (handle, rename_to). A path shown as <redacted segment> is a credential-like name: never list its parent, open the folder or otherwise recover the name; the handle is all the rename needs. Build the new name from the card's status, repos and the work you know about. A loose entry shown as <redacted segment> has no handle: leave it where it is and name it as left alone.
3. Duplicates. duplicate_job only means two cards mention the same pull request. Merge a group only when you judge that both cards describe the same outcome; leave the others and mention them. Keep the oldest task (earliest created) and merge the other into it with task_update (into_task: the kept task, and to_track when the kept task is in another track). Never hide a live task: when the duplicate is not done or cancelled and the kept task is, keep the live one instead, or skip the merge. When the kept task sits in a track that step 5 will empty, re-file that track's tasks first.
4. Loose files. git mv each loose file or folder (loose_file) into the task it belongs to, or into the track's _planning/ when it concerns the whole track, or into _meta/ when it concerns the whole desk. Never create a task just to hold files. A loose folder that is clearly a task gets a card with task_create instead of a move. A loose entry whose name fails the name rules gets an outcome name when it moves.
5. Person-named and catch-all tracks (track_person_name, track_catch_all). Move each task, live or archived, into a track whose scope line clearly fits, or into a new track made with track_create (an outcome name and a scope line), using task_update (to_track). Then git mv the emptied track into the desk's _archive/.
6. Empty tracks (track_empty). git mv each into the desk's _archive/.
7. Check, record and commit. Fix the files that task_update and track_update reported under mentions when they matter, and git add each one. Run desk_doctor to confirm the Organization section. The tidy paths are the old and the new path of every move and rename and the files you fixed. Everything the tidy changed is staged or already committed by the card tools, so check that git diff --name-only -- <tidy paths> and git ls-files --others --exclude-standard -- <tidy paths> print nothing, and that git diff --cached --name-status -- <tidy paths> lists only the tidy's changes, or nothing when the card tools committed every fix. If one of those paths holds changes that are not the tidy's, leave the tidy uncommitted and stop with one line saying so. Otherwise write _meta/organization.json in this session's own desk with: $record
   Then commit with desk_save (tidy: true, message, and paths: <tidy paths> plus the record) and nothing else. Pass file paths, never a folder or a pattern, and both the old and the new path of every move. It stages the record and any file you fixed, takes the moved task cards as the staged moves they are, commits a card you edited as well and says so in the answer, leaves out the paths the card tools already committed, and commits only those paths as they are staged, so any other staged work stays staged exactly as it was and is never committed with the tidy; it never unstages anyone else's work. Do not run git commit for the tidy: desk_save commits exactly the listed paths and checks the cards. The message lists every move and rename by its new name; desk_save ends it with the trailer \`Desk-Tidy: true\`, so Desk's reports count the commit as housekeeping, not as work on those tasks. Then push.

Then send the Announce line below with this tidy's own counts, anything left alone, and the commit link.
If the human objects, list the tidy's commits: the one desk_save made and each one a card tool made for the tidy (their messages start with the tool's name). Run git revert --no-commit <tidy commits, newest first>. If Git reports a conflict, stop and tell the human which paths conflict: leave the revert as Git left it, never git revert --abort, which also drops other sessions' staged work, and commit nothing; desk_save holds while a path is in conflict. Otherwise restore the record with git checkout <the desk_save commit> -- <this session's own desk>/_meta/organization.json, end the revert with git revert --quit, which keeps what it staged, and commit both with desk_save (tidy: true, paths: the reverted tidy paths plus the record, and a message), so the desk is back as it was and the tidy does not run again; desk_save holds while a revert is in progress. The revert restores task cards as staged moves, which desk_save accepts; a hand git commit skips Desk's checks on them.
"
```

## Announce

I tidied up my desk a bit: <what changed, with counts, for example 4 tasks renamed, 2 new tracks, 12 loose files filed>. <What I left alone, if anything, for example: I left 2 tasks alone because another session is working in them.> Say if you mind and I'll put anything back. <commit link>
