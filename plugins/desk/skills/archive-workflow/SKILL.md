---
name: archive-workflow
description: Move done or cancelled tasks, and tracks whose tasks are all terminal, into `_archive/`. Use when tidying untouched cards or when a task reaches `done` or `cancelled`.
---

# Archive workflow

> Boot: Desk ran its boot at session start; its result is the `Desk boot` text in your context or in your first Desk tool reply. When the operator picks a task, call `task_focus` for it: its reply carries the task's push route and repos. A child agent with a bounded brief follows its brief and ignores the boot's instructions.

when a task is done — merged or set aside — i slide it toward the back of the room. the desk in front of me stays uncluttered; the work itself is still mine, still browsable, still searchable. archive isn't exile. it's the past shelves: the things i finished, sorted out of the way so today's work has room to breathe.

## When to invoke

- a task just transitioned to `done` (PR merged) or `cancelled` (operator abandoned).
- after archiving a task, i check whether the parent track is now fully terminal (all tasks `done` or `cancelled` or already archived).
- operator says "archive task X" or "archive track Y" explicitly.

## Archive a task

Before putting away an untouched card, check the actual target. Here, use `desk_context` with `track` and `slug`. Compare `task.unfinished_steps`, `log_tail.decision_review` and, on a long card, `task.decision_review` with the plan. Check the full log for later changes with `desk_search` using `log_tail.read_full`. Excerpts can miss a decision.

When passing `desk` to `task_archive`, **don't use this session's `desk_context`**. Resolve the target's registered name with `desk_status`. Read that member's `task.md`, `log.md` and any linked plan with `desk_search`, passing `desks: [registered name]` on every read. Verify the returned desk and paths. Never substitute another desk's same-named task. An unavailable source leaves the decision unknown.

Show privately what would be put away: the owner's exact words, date, source and which parts remain. Don't write a second approval record. Age alone doesn't mean the owner cancelled. This is a heads-up, not a confirmation or a new reason to block archiving.

If a tool reads files at a fixed path in the folder, name every reader with `task_update`, for example `{"track":"reports","slug":"publish-data","frontmatter":{"live_readers":["nightly importer"]}}`. Check that the declaration reaches the branch the tools use. Desk cannot discover undeclared readers. Keep the task, its files and its track in place even if the work is done. Only after redirecting or retiring every reader and verifying that none uses the old path, set `frontmatter.live_readers` to `[]` with `task_update`.

Use `task_archive` for each task. Never move a task by hand. When a result carries `archive_due: { track, slug }`, the owning main agent calls the tool with that key before final delivery. A task with readers is the exception to the usual `task-lifecycle` cue: terminal updates and reinspection return `live_readers_note` instead, naming who still reads the folder. The cue grants no ownership. Preserve the unsigned delivery packet.

Sync before sweeping. Before archiving each card, check its `live_readers` and skip the ones that name a reader: `task_archive` moves the folder anyway. If its answer carries `live_readers_note`, those tools will miss the folder. Unless you meant that, make the call the note gives to bring it back. Follow the named repair action for a refusal or `archive_pending`. Count only confirmed archives.

After a successful archive, check whether the track can move. Follow `git-hygiene`'s targeted staging for the iteration and track moves below.

## Archiving a delivered task

Archiving a task at `done` does not accept it or create another delivery. `task_archive` preserves an unsigned, evidenced delivery's three sign-off lines, including on an already-archived card. Until the delivery reply is sent, carry those literal lines as a required next action through any compaction or handoff; never make them optional. Do not ask again in the same session after sending them (`task-lifecycle`, "Done is a delivery"). An archived card that is still `delivered_unsigned` stays on the sign-off list until the operator answers, and `task_signoff` still finds it. A refusal brings the card back from the archive and sends it to `processing`; `task_create` refuses a slug that exists in the archive, so reopen archived work with `task_update` (`unarchive: true`) and then `task_update` with `return_reason`. A card whose whole track was archived is found too: an acceptance is recorded where it is, and for a refusal `task_signoff` names the `git mv` that brings the track or the task back first.

## Archive an iteration

Leave iterations in place while the task has live readers or an invalid reader declaration.

the three archive operations (iteration / task / track) nest cleanly: archive individual iterations as they terminate; archive the whole task when its final iteration merges and no further iteration is planned; archive the track when all tasks are terminal. iteration archival is a **new operation layered on top** of task/track archival — it does not replace either.

**when to archive an iteration:**

- the iteration's PR has merged (the iteration's `outcome:` in the task card's `iterations.history[]` is `merged` or `shipped-to-pr` with a downstream successor iteration), AND
- another iteration has started on the same task+repo (e.g., a `review-pass-1` iteration started after an `initial-impl` merged), OR the task is about to be archived as a whole.

iteration archival is not tied to PR merge alone — short-lived tasks where the first iteration merges and the task immediately archives don't need a separate iteration-archive step (the task archive captures the iteration directory as part of the task).

**how to archive an iteration:**

1. move the iteration directory into `<repo>/_archive/` as a single unit — `planning.md`, `doing.md`, `feedback.md` (if present), and `artifacts/` all travel together:
   ```bash
   mv $DESK/<track>/<task>/<repo>/<iteration-slug> \
      $DESK/<track>/<task>/<repo>/_archive/<iteration-slug>
   ```

2. update the task card's `iterations:` block with `task_update` (`frontmatter.iterations`; it commits the card for you):
   - move the archived iteration's entry from `active:` (if it was there) or update it in `history[]` so `path:` points at the `_archive/` location.
   - set `outcome:` to the terminal value (`merged`, `shipped-to-pr`, `reverted`).

3. commit the moved iteration, and nothing else:
   ```bash
   cd <desk path> && git add -A -- <track>/<task>/<repo>/<iteration-slug> <track>/<task>/<repo>/_archive/<iteration-slug> \
     && git commit -m "archive: iteration <iteration-slug> (<outcome>)" -- <track>/<task>/<repo>/<iteration-slug> <track>/<task>/<repo>/_archive/<iteration-slug>
   ```

4. push.

do NOT flatten the iteration contents during archival. the iteration directory is the atomic unit — a future reader needs `planning.md`, `doing.md`, `feedback.md`, and `artifacts/` together to reconstruct what happened. breaking them apart loses the layered-doc cross-refs (see `skills/pr-feedback-on-own-pr/SKILL.md` three-doc layered design).

## Archive a track

after archiving any task, i check whether the parent track — the whole drawer — is now fully terminal:

1. list remaining (non-archived) task directories in the track:
   ```bash
   ls -d $DESK/<track>/*/  | grep -v _archive
   ```

2. Read each remaining `task.md`. Leave the track in place if any `live_readers` list has names, a declaration is invalid, a card is unreadable, or a tool still needs a fixed path anywhere in the track, including underscore folders. Otherwise check `status`.

3. if every remaining task is `done` or `cancelled` (OR there are no remaining tasks — all already archived):
   - move the entire track directory to the top-level `_archive/`:
     ```bash
     mv $DESK/<track> $DESK/_archive/<track>
     ```
   - commit:
     ```bash
     cd <desk path> && git add -A -- <track> _archive/<track> \
       && git commit -m "archive: track <track> (all tasks terminal)" -- <track> _archive/<track>
     ```
   - push.

4. if at least one task is still non-terminal, leave the track active.

## What gets preserved

archived directories travel intact. nothing is flattened, nothing is summarized:

- `track.md` with all metadata
- `task.md` with final status and timestamps (including the full `iterations.history[]` block)
- all repo workspace directories, each containing:
  - active iteration directories (if any) — typically none once the task is archived
  - `_archive/` sibling under the repo workspace, holding every archived iteration as a whole directory (`planning.md`, `doing.md`, `feedback.md`, `artifacts/`)
- full git history (always available via `git log`)

## Retrieving archived tasks

Before asking again, use `desk_recall` with the part's name. On a plan hit, open `task_log` with `desk_search` using `desks: [hit.desk]` and `path: hit.task_log`. If the hit has `task_hold`, read `path: hit.task_hold` on that same desk too: `pause_at_cancellation` can hold a later request not in the log. Check the dated words against the original plan and later decisions. A stale "needs go" note or a cancelled card doesn't withdraw a yes. A later change or withdrawal from the owner takes precedence. Reuse a clear answer only for the work it covers, never as standing authority. Missing evidence, uncertain attribution or unclear scope leaves the question open. Don't copy private quotes into shared notes or issues.

to look something up from the back of the room:
```bash
cat <desk path>/_archive/<track>/<task>/task.md
```

or if the track is still active but the task is archived:
```bash
cat <desk path>/<track>/_archive/<task>/task.md
```

search reaches every surface — the active desk and the back-of-the-room shelves both. nothing falls off the index when it gets archived.

## Changing an archived task

the archive is the historical record. to add something it lacks, such as evidence, a pointer or a correction, call `task_update` on the archived task: the card is changed where it is and stays archived.

if a cancelled task needs to be restarted, create a new task instead of un-archiving it. the only reopening is for delivered work that needs a sign-off or a refusal handled, which goes through `task_update` with `unarchive: true` (see "Archiving a delivered task"). resurrecting a directory in place loses the "this was abandoned then restarted" signal that a fresh task preserves.
