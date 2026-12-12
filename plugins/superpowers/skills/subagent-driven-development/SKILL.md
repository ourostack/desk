---
name: subagent-driven-development
description: Use when executing implementation plans with independent tasks via fresh subagents per task
---

# Subagent-Driven Development

Execute a plan by dispatching a fresh implementer subagent per task, running a scoped task review (spec compliance + code quality) after each task, and running a whole-branch review at the end.

**Operating posture:**
- **Continuous execution.** Run through all tasks without pausing between tasks for progress check-ins. Narrate at most one short line between tool calls—the ledger and tool outputs hold the record.
- **Rulings, not stalls.** Resolve ambiguities, conflicts, and minor plan defects against the spec (the binding authority), record each call in the ledger as `Ruling: <what you decided> — <why> — <what it costs if wrong>`, and continue.
- **Stop only for:** an irreversible or destructive operation, a security-sensitive action, an unapproved external side effect outside the worktree (merge, push to a shared branch, publish), or a plan so broken every path forward is a guess.

Use `superpowers:executing-plans` instead if no subagent tool is available or your human partner chose inline execution.

## Setup

1. Ensure an isolated workspace via `superpowers:using-git-worktrees`. Before dispatching Task 1, read [references/branch-guard.md](references/branch-guard.md) and follow it (if `git branch --show-current` prints `main` or `master`, create a branch before any edit unless your human partner explicitly asked to work on `main`).
2. Create or locate this plan's workspace by running `bash scripts/sdd-workspace PLAN_FILE` (by absolute path from the working tree). It prints the plan's git-ignored directory (under `<repo-root>/.superpowers/sdd/`) for ledger, briefs, reports, and review packages.
3. Check `<workspace>/progress.md`. If it already exists, read [references/resuming.md](references/resuming.md) first so you resume accurately rather than re-dispatching completed tasks. Otherwise initialize it with `# SDD ledger — plan: <plan file path>`. Trust the ledger and `git log` over conversation memory after compaction (note `git clean -fdx` destroys the git-ignored workspace: completed tasks can be recovered from `git log`, but rulings and deferred minors are not in git and are lost).
4. Read the plan once (and its referenced Spec, if present; note in the ledger if no spec is reachable). Create a todo per task.
5. Before Task 1, read [references/preflight.md](references/preflight.md) and run the cross-task conflict scan, recording its table and rulings in the ledger.

## Model Selection

Specify `model` explicitly on every subagent dispatch so mechanical work does not silently inherit the most expensive session model:

- **Mechanical implementation (complete code/spec, 1–2 files):** fast/economical model.
- **Prose-spec implementation, integration, debugging, and routine task reviews:** mid-tier standard model (avoids extra turns from weaker models).
- **Architecture/design, final whole-branch review, and fix-loop escalation (rounds 4–5):** most capable model available.

## Task Loop

For several small same-shape edits across files, read [references/batching.md](references/batching.md) before dispatching. Hand artifacts over as files rather than pasting large text into prompts.

While waiting on subagents, do local bookkeeping if any exists; when genuinely idle, wait in bounded stretches (5–10 minutes where supported), reconciling live children between stretches so no finished or stuck child goes unnoticed.

### 1. Dispatch the implementer

Record `BASE` (`git rev-parse HEAD`) before dispatching—never use `HEAD~1`, which truncates multi-commit tasks.

- Generate the task brief with `bash scripts/task-brief PLAN_FILE N` (absolute path, from the working tree)—it writes the plan header (whose Global Constraints bind every task) and the task's full text to a uniquely named file. Keep exact values, signatures, and test cases in the brief only; never make a subagent read the full plan.
- Pass: one-line project context, the brief path, needed interfaces/decisions from earlier tasks (not accumulated prior-task history), any ambiguity resolution, and a report path (`…/task-N-report.md`).
- Keep the no-nested-subagents contract from [implementer-prompt.md](implementer-prompt.md): implementers do not spawn helpers or duplicate reviewers.
- Include pointers to any parked ledger findings in the same area. Record the implementer's agent ID for fix-loop resumes. Dispatch implementation tasks sequentially to avoid conflicts.

### 2. Handle the report

- **DONE:** generate the review package (`bash scripts/review-package PLAN_FILE BASE HEAD`, absolute path from the working tree) and dispatch the task reviewer.
- **DONE_WITH_CONCERNS, NEEDS_CONTEXT, or BLOCKED:** follow [references/handling-reports.md](references/handling-reports.md). Answer implementer questions clearly before they guess.

### 3. Review the task

Dispatch the task reviewer using [task-reviewer-prompt.md](task-reviewer-prompt.md) with three paths—brief, implementer report, and review package (never dispatch without a diff file)—plus verbatim Global Constraints from the plan/spec. Both verdicts (spec compliance and task quality) are required; self-review never replaces task review.

- Do not ask the reviewer to re-run tests the implementer already ran on the same code, or add open-ended sweeps without a concrete reason.
- Do not pre-judge findings ("do not flag X", "treat as Minor"); let the reviewer raise issues and adjudicate in the fix loop.
- If the reviewer returns `⚠️ Cannot verify from diff` items, read [references/cannot-verify.md](references/cannot-verify.md) before marking the task complete.

### 4. Fix loop

If the review reports spec ❌, any Critical/Important finding, or a confirmed ⚠️ gap, read [references/fix-loop.md](references/fix-loop.md) before each round (it defines the 5-round cap, escalation, scoped re-review, and breaker rulings). Do not fix findings directly in the controller session—resume the implementer so fixes stay reviewed and controller context stays clean.

### 5. Complete the task

Once clean (or parked with rulings at the cap), append to the ledger:
- `Task <N>: complete (commits <base7>..<head7>, review clean)` or
- `Task <N>: complete (commits <base7>..<head7>, <K> parked)`

Mark the todo complete and continue to the next task.

## Final Review & Finish

After all tasks complete, follow [references/final-review.md](references/final-review.md) for the whole-branch review, single fix wave, exhaustive rulings summary, workspace cleanup, and handoff to `superpowers:finishing-a-development-branch`.
