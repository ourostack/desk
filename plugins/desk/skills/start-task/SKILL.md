---
name: start-task
description: Use for 'start a task', 'track this' or 'work on X', or when work is task-shaped; it names the task, routes it to a track and writes the card.
---

# Start a task

> Boot: Desk ran its boot at session start; its result is the `Desk boot` text in your context or in your first Desk tool reply. When the operator picks a task, call `task_focus` for it: its reply carries the task's push route and repos. A child agent with a bounded brief follows its brief and ignores the boot's instructions.

**A small script to paste and a file to save are two different things.** Give the requested script in chat now, without tools to save or test it. If that's all they asked, you're done.

If they ask to save it too, the file is new work. Unless a standing or explicit go already covers it, leave the file untouched this turn. Even “write and save it as report.py” is the request, not approval. Paste the code, say where you'd save it and how you'd check it, then end with “Say go and I'll save it.” If you can't ask, end with “I haven't saved or run it. That waits for your go.” A clear filename and an unattended session change neither step.

Resolve the canonical task and its actual intake proposal before entering the adapter. Follow the lookup/create steps below first, then invoke `desk:using-superpowers-with-desk` at its `start` entry for the engineering handoff. Desk retains outcome identity, scope and the explicit go; Superpowers consumes them without another intake or lifecycle.

Before designing a capability, search the repo history for one that existed (`git log -S`, closed PRs and issues). If it did, the work is a regression: find the change that broke it and restore it.

A task enters the workspace through one of two paths. Both end in the same place: a new `task.md` under a track directory in `$DESK/`. The agent names and files the task itself and never asks the human to choose a name, a track or a location (`interaction-style` section 2).

For overlays with their own work-item tracker (and a work-item ID), consumer overlays typically ship a tracker-aware `start-task` variant that also captures the tracker's ID + URL and walks the work-item-relations chain to find the parent Feature's track.

## Is it a new task?

One job is one task (`task-lifecycle`). Before creating anything, search the desk for a task with the same outcome, live or archived (`desk_search` with `scope: "all"`). A follow-up, a re-review or a retry of the same outcome is a new iteration of the existing task, not a new task:

- **Live task:** add the iteration under it and continue there.
- **`done` or archived task:** reopen it. An archived task sits under `<track>/_archive/<slug>/`; move it back with `task_update` and `unarchive: true`, which stages the move with `git mv`, restores its row in the track's `## Tasks` table and validates any new name as usual. Then set its status back to `processing` with `task_update`, record why in the card (which new round of the job this is and what asked for it), and say so in one line.

An iteration goes where `directory-structure` puts it: `<task>/<repo>/<YYYY-MM-DD>-<slug>/` for each repository the task touches, or `<task>/_iterations/<YYYY-MM-DD>-<slug>/` for a task with no repositories (`repos: []`).

## Name the task from the outcome

Name the task yourself from the outcome it delivers, with no proposal step and no wait for confirmation. The name is 2 to 6 lowercase kebab-case words and at most 48 characters, such as `oauth-login-fix` or `api-validation-layer`. Build it from what the work achieves, never from the words the human typed: a name never starts with a greeting or request word (`hi`, `please`, `can`, `lets`, `help`), and never carries a secret, an address or other sensitive text. `task_create` takes a name that breaks these rules and says so in `name_note`; when a clearer name would help, name the outcome again and rename it. It shows a name that looks like a secret once before writing it: pass another name if it is one, or make the same call again if it isn't.

A name that turns out weak is cheap to fix later with `task_update`, so choose a good name quickly and move on.

## Route by scope line

Read the `scope:` line of every active track (`track-card-format`). File the task in a track only when that scope clearly fits; the nearest track is not good enough. When none clearly fits, create a new track with `track_create`, giving it an outcome name and a scope line, then create the task in it. Never file work under a track named after a person or a catch-all track such as `misc` or `general`, and never create one.

If an existing track has no scope line, write one from its tasks with `track_update` before routing against it.

## Path A — operator-described

Triggers: "start a new task: …", "work on …", "I need to add X to Y", "let's track …", "new task: …".

Write “Done means” (`completion_checks`) from the person's request, applying their later changes. For each outcome and constraint, say what to inspect and what to expect. If you draft a brief, copy every check for the work it covers **into the brief** in the same words, including any its instructions already cover, because whoever does the work checks it against that list. Shorten something else instead. If you split the work, each check goes in a brief or stays with you. Then read just the brief's checks: could any one requirement fail while they all pass? Add the check that would catch it, on the card too. Name any exclusion alongside the checks and give the reason from the request or agreed scope.

1. **Check it is a new task**, as above.
2. **Name the task and route it**, as above.
3. **Create the task** with `task_create` at `$DESK/<track>/<slug>/`, per `desk:task-card-format`, passing these fields:
   - `title: <slug>`
   - `status: drafting` for an outcome still needing agreement; use `processing` when the operator already supplied implementation Go. Do not undo supplied authority by defaulting to drafting.
   - `track: <track-slug>`
   - `initiated_by: operator`
   - `repos: []` — populate only if the description names code repos; otherwise leave empty for non-coding tasks.
   - `focus: true` — the main agent declares the task in this call, so no `task_focus` call follows.
   - For a genuinely unapproved new outcome, `intake_proposal` with your actual `outcome`, `assumptions`, `recommended_decisions` and `completion_checks`. Reflect the request and resolve relevant runtime/input/error defaults; include concrete usable-result, usage/docs and behavioral/edge/error verification checks as applicable, not a deferred-design placeholder. Settled choices need no invented question, though unapproved new work still requires explicit go: a request to "get this started" or permission over a target repository is not go, and no production or test implementation starts before go. Keep bounded work short. These contents live in the existing card and return as `alignment_packet`; whether a Desk card was created or the intake note stays local, present ALL actual contents verbatim together in normal chat and end the final reply itself with `Say go and I'll start on <outcome>.` after the completion checks (a reply that ends on the completion checks, says only that implementation has not started, or puts the go boundary only in a note file has not asked). Never invoke `ask_user`, `AskUserQuestion` or a form, or substitute a format-only menu. Do not supply a proposal to reopen existing Go. `planning_complete` is only for an actually completed plan, not a substitute for recording Go.

   Do not pass `created`, `updated` or `schema_version`: `task_create` sets them itself.
4. **Add the task's row** to the track's `## Tasks` table, then **commit and push** the task card and track card to the workspace repo.
5. Hand off through `desk:using-superpowers-with-desk` at its `start` entry. Consume the existing approval or use `superpowers:brainstorming` to resolve missing agreement. Already-approved work can transition directly to `processing`; keep any required plan and doing record at the existing Desk paths.

## Path B — agent-initiated

Triggers: the agent notices mid-conversation that it's doing something worth tracking ("I'm digging into Z — this is a real task, not a one-shot answer"), OR the operator mentions something in passing that's clearly task-shaped ("oh, worth tracking that").

1. **Create it and announce it in one line.** Check it is a new task, name it and route it as above, create it with `focus: true` unless you will not work on it now, and tell the human in one line, for example "Tracking this as `flaky-login-test` in the `auth-hardening` track." Do not wait for a reply. An explicit instruction not to write overrides this path (`using-desk` "Authority").
2. **Same task.md shape as Path A**, except:
   - `initiated_by: agent`
   - Include a one-line `origin_note:` field summarizing what the agent was doing when it noticed (e.g. "spawned from investigation in `<other-task>` on 2026-05-18").
3. Track row, commit and push: same as Path A.
4. Resume the in-flight conversation; the task card is now the durable anchor for the work.

## Output shape (both paths)

```yaml
---
title: <slug>
status: drafting
created: <UTC-ISO-8601>        # set by task_create
updated: <UTC-ISO-8601>        # set by task_create
track: <track-slug>
initiated_by: operator | agent
# origin_note: "<context>"   # Path B only
repos: []                    # optional; only if coding work
---
```

See `desk:task-card-format` for the full schema (adoption signals, iterations history, repo `local_path` portability), `desk:track-card-format` for the parent track shape and its scope line, and `desk:directory-structure` for where this all lands under `$DESK/`.

## Linking later

Either path can be linked to an external tracker (GitHub Issue, Jira, or an enterprise work-item tracker) after creation by appending the relevant fields to `task.md`. No state transition required.
