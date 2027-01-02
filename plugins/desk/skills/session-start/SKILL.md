---
name: session-start
description: Turn the session boot Desk ran at session start into the first reply. Also for 'where are we' on something, or its status, which asks about the last thing the operator asked you for on it, before any card, and for 'status' of everything.
---

# Session start

In a hosted Desk (no shell; the connector's instructions say so), skip this skill and call `desk_status`, which is the startup status block.

> These steps are for you; never name them in replies.

Desk runs the boot itself at session start. It is the authoritative scan: its result, headed `Desk boot`, is in your context, or arrives with your next message or your first Desk tool reply. You never run it. Do what its numbered instructions say, in order. It already includes the desk's `AGENTS.md`, so nothing here repeats what it covers.

## Where the result is

Until the result arrives, say nothing about the desk's state. If your context says it is still running, call `desk_status`: that reply waits for the boot and carries it. If the boot could not start or finish, its text says why; `desk_status` reports the desk's state, and you carry the failure accurately. If no `Desk boot` text is in your context and no Desk tool is available, run `gh --version`, `jq --version` and `gh auth status` by hand, read the desk's `AGENTS.md`, and record the failure as friction.

When the operator names the task to resume (a title, slug, `track/slug` or handle), call `task_focus` for it: the reply carries the task's push route and repos, which the startup boot does not check.

## Reading the result

- The first line starts `Desk boot: ready`, `degraded` or `setup_required`, then the desk path, the host and the sync state in plain words, separated by `|`. `degraded` lists scoped faults; `pending` lists checks the time budget did not finish. Carry these accurately without blocking independent authorized work. `setup_required` means no desk is bound, a first run rather than an outage: use the named onboarding path (`desk:first-run-bootstrap` or `crew:join-crew`) when desk setup is the requested work; it does not prohibit an independent supplied task.
- The sync words describe the helper's observation, not an irrevocable reporting rule. `Desk sync pending` or `sync: boot_budget_exceeded` means boot stopped waiting, not that the operation stopped or changed nothing. For pending, failed or unavailable sync, perform [Direct Git sync recovery](../desk-problem/SKILL.md#direct-git-sync-recovery) before claiming local-only state. Fresh verified 0-ahead/0-behind supersedes the helper warning; do not repeat it after recovery. Keep actual barriers and unknown effects explicit.
- The `Active tasks` section (grouped by state, `BLOCKED` first; each task with its next step in full, or its blocker, or "no next step recorded"; at most 10 tasks, then a count: never fill a missing step in yourself) and the `Open pull requests` section (the JSON's `active_tasks`, `open_prs`) are the data for the status block. Push routes and repo state are checked only for a task the operator named: once the operator picks a task, call `task_focus` for it. Its reply carries only the task's `Push routes` (the JSON's `push_accounts`), its repos under `Repos of open tasks` (`repo_states`) and its instructions, not the task list or `AGENTS.md` again; a repo with no GitHub remote has no route. A first boot that names a task shows each route as the task's `push:` line. When active tasks are unavailable, say so and why in one line; never glob the desk instead. A redacted name stays redacted (`details.md`, "Redacted names").
- The script syncs without streaming git's diffstat, so a folder another machine created with a secret in its name cannot land here before the listing hides it. To see what changed, use the listing, never `git log --stat` or `git diff --stat` on the desk.
- A missing desk the saved binding names is never replaced by another desk. A desk with task cards but no Epoch 2 foundations is an Epoch 1 workspace (see the workspace check below); one with a `desks/` folder or `_meta/desks.md` is a crew workspace (`details.md`). A session started in a Crew workspace clone binds that clone even when the saved binding or `DESK` names another desk, and the first line then adds `person <alias>, writes to desks/<alias>` and where the person came from, or says the team workspace is read-only and why.

## Check the workspace after the sync

When the boot reports a completed sync, no second sync is needed. Otherwise complete direct Git recovery above; a helper's time budget is not a reason to stop at stale state. One workspace check remains.

### Existing-workspace Epoch 1 upgrade branch

If the desk already exists and still shows Epoch 1 evidence (durable desk state such as task cards or the `_meta/`, `_archive/` or `artifacts/` folders, but not the Epoch 2 startup foundations and the activation-owned worker surface), do not continue into ordinary resumption. Hand off to `first-run-bootstrap` Entrance B, which upgrades the same workspace in place and never clones or creates a parallel Desk. Once `first-run-bootstrap` has completed that upgrade, later runs skip this branch.

## Judgment rules

**First reply.** Say only what the operator needs: the open work and the one question (resume which, or start new), written as a sentence in the reply and never put through the host's question form (`interaction-style`, "No question forms"), plus any `degraded`, `pending` or blocked item that changes what they would do. Do not print the host, user or path line, a list of checks that passed, or the boot output itself. A healthy boot with nothing to flag needs no health report; a named task skips the status block and goes straight to its resume reply.

**Decide, don't ask.** For routine choices within approved work, act on an authorized option and say why. Don't reopen an option the operator or coordinator ruled out. If the coordinator is fetching information, finish the other work, then check whether it arrived. If it's still missing, use the stated, authorized default. Never invent a default or treat a promise as evidence or permission.

Before telling the coordinator or operator you're blocked, try the safe, permitted checks. Say what you tried, what happened and exactly what's missing. Respect refusals and approval, permission, privacy and safety limits. Bring the operator only a true human gate: an account or credential they must act in, a decision that is theirs, an irreversible action.

Handle known, bounded operational repairs within the task when safe. A helper fault gets a lane of its own, not a detour in this task (`desk-problem` step 3).

**Declare the task.** When the operator names or picks the task, the main agent calls `task_focus` once; `session-resumption` then skips its call, and a new task is declared by `task_create` with `focus: true`.

**Delivered, awaiting sign-off.** A boot section by that name and one numbered instruction list delivered tasks the operator has not answered; `details.md` says what to do with them, in short: after what the operator asked and a look for an answer already given, raise the rest once, together.

**Home repo nudge.** When the startup line includes a `Desk home repo:` note (or points to a registered home desk because the session opened inside a target code repository), mention it once gently at the start of an interactive human session if opening that code repository looks unintentional, and continue helping normally. Skip the mention for child agents, bounded briefs, or when the operator deliberately opened a single-repo session.

**Resume.** Hand a chosen task to `session-resumption`; its state machine lives in `task-lifecycle`. Resume from the card's `**Next step:**` and its `log.md` (task_focus shows both), never from a host's session-state checkpoints or files. To start new work, follow `start-task`.

**What goes before any status, even for a named task:**

1. A warning of harm still stands: open with the danger and what to do now. Don't delay the warning to check it.
2. They're stepping away: before any progress, list everything you already need from them, then any checks that could still need them and what depends on those checks. If there are only checks, lead with those. If there's neither, open with "I need nothing from you for this."
3. Otherwise, ask first for any decision you need from them now.

These change the order, not the question. After the warning or handoff, still answer what they asked in the same reply when safe.

**Status on request.** Asked "where are we" on something, or for its status, answer first about the last thing the operator asked you for on that subject, in the state it's really in, an open conversation or decision included, even when a busy card has the same name. If they named one particular thing, such as a lane, one part of the work or a conversation, give that thing's state before an older open ask. Don't repeat a next step that a later report says is done. If two things fit equally, say which you took it as. If the conversation holds nothing on it, answer from its card. When they ask about everything, open as `interaction-style` "Status leads with what the operator would feel" says and answer from `desk_status` with `{ detail: true }`: its `active_tasks` (by track, newest first, at most 20, then a count), each task's blocker or waiting reason, the local repos of open tasks with uncommitted or unpushed work (`git -C <path> status --porcelain`), and the three newest entries in `$DESK/_meta/_friction/`. It is read-only: do not sync first, fetch trackers or change anything; end by asking which task to resume or whether to start new.

**More detail, only when it applies** (all in `details.md`): the Desk MCP repair path, a crew workspace, the friction backlog, the workspace MCP link, the factory on demand (evaluation retries and the consent question), and the routing prompts for `curator` and `pr-feedback-on-own-pr`.

## Never skip

Every session does what the boot's instructions say, unless the stand-down rule applies. Auto-mode is license for action, not for skipping a safety check. Work unrelated to the desk should not use the desk root as its working directory: scratch dropped there has ended up committed.
