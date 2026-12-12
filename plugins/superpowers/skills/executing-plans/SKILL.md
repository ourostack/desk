---
name: executing-plans
description: Use when executing an implementation plan inline in the current session (partner chose inline or no subagent tool is available)
---

# Executing Plans

Execute the plan task by task in this session, using TDD as the per-task gate, a disk-backed ledger for recovery, and one fresh-context review of the whole branch at the end.

**Operating posture:**
- **Never on `main`/`master`.** If you are on `main` or `master`, create a branch for this plan before touching any file (see Setup). No commit of this plan lands on `main` unless your human partner explicitly asked to work on `main`.
- **Continuous execution.** Work through all tasks without pausing between them for progress check-ins; narrate at most one short line between tool calls.
- **Rulings, not stalls.** Resolve ambiguities, conflicts, and minor plan defects against the spec (the binding authority), record each call in the ledger as `Ruling: <what you decided> — <why> — <what it costs if wrong>`, and keep going.
- **Stop only for:** an irreversible or destructive operation, a security-sensitive action, an unapproved external side effect outside the worktree (merge, push to a shared branch, publish), or a plan so broken every path forward is a guess.

## Setup

1. Ensure an isolated workspace via `superpowers:using-git-worktrees`. Run `git branch --show-current`: if it prints `main` or `master`, create a branch before your first edit (a worktree, or at least `git switch -c <plan-file-basename>`) and make every commit there—this needs no permission, so do it and keep going. Commit on `main`/`master` only when your human partner explicitly said to work there ("execute the plan", "implement it", and "go ahead" are requests to do the work, not consent to commit on `main`). Name the branch in your final message.
2. Run `bash ../subagent-driven-development/scripts/sdd-workspace PLAN_FILE` (absolute path, from the working tree) to get this plan's workspace under `<repo-root>/.superpowers/sdd/<plan-basename>/`—shared format with `subagent-driven-development`.
3. Check `<workspace>/progress.md`. If its first line names your plan, skip tasks with a `Task <N>: complete` line and resume at the first incomplete task (trust the ledger and `git log` after compaction; note `git clean -fdx` destroys the git-ignored workspace, leaving completed tasks recoverable from `git log` but losing rulings and deferred minors). Otherwise create it with `# SDD ledger — plan: <plan file path>`.
4. Read the plan (and its Spec, if reachable; note in the ledger if missing) and create a todo per task. Load `superpowers:test-driven-development` before Task 1.
5. **Pre-flight interface scan:** for each pair of tasks where one consumes what an earlier task produces, check compatibility and record any mismatch + ruling in the ledger (`Pre-flight: no shared interfaces` if none share interfaces).

## Task Loop

Redirect verbose test output to a workspace file and inspect its tail so your context stays small.

1. **Take the task:** run `bash scripts/task-start PLAN_FILE N` (absolute path from the working tree) to get the brief path and `BASE` SHA. Read the brief for exact values, signatures, and test cases. Mark the todo in progress.
2. **Work the steps:** follow the RED–GREEN order under `superpowers:test-driven-development`. Compare each command's actual output against its `Expected:` line:
   - Matches → continue.
   - Code is wrong → use `superpowers:systematic-debugging` to fix root cause.
   - Plan is wrong → rule on the smallest spec-compliant change, append `Task <N>: Ruling: <finding> — <what you decided and why>` to the ledger, and continue.
   Commit per the plan's commit steps (`BASE` covers multi-commit tasks; never use `HEAD~1`).
3. **Complete the task:** confirm every named test ran, every `Expected:` output matched, and every deviation has a `Ruling:` line (`superpowers:verification-before-completion`). Run `bash scripts/task-done PLAN_FILE N BASE -- <test command>` (absolute path from the working tree). On pass, it appends `Task <N>: complete (commits <base7>..<head7>, tests: <command> → exit 0 — <last line> (log: task-<N>-tests.log))` to the ledger; mark the todo complete and move on.

## Final Review & Finish

1. Before building the review package, finish the plan's closing sections: the last task's brief ends at the first plan-level heading after it (`task-brief` names it on stderr when it stops), so read those sections directly in the plan, run every check they name comparing each `Expected:` line, and fix any failure like a failing step (plan-authoring notes like self-review or execution handoff are not steps). Then generate the branch diff package: `bash ../subagent-driven-development/scripts/review-package PLAN_FILE MERGE_BASE HEAD` (absolute path, `MERGE_BASE` from `git merge-base main HEAD`).
2. **With a subagent tool:** dispatch a fresh reviewer on the most capable available model using [code-reviewer.md](../requesting-code-review/code-reviewer.md) with the package path, plan/spec paths, any Review Focus section verbatim, and the ledger's `Ruling:` lines.
   **Without a subagent tool:** perform a separate self-review pass using `code-reviewer.md`, ledger `Final review: self-review (no subagent tool)`, and note that limitation in your final message.
3. **Triage and fix:** re-grade findings by user-visible effect (not merely spec silence), and rule on every item in the reviewer's "Declined to judge" list (`Final: Ruling: <behavior> — <rationale> — <cost if wrong>`).
   - **Critical and Important:** fix in ONE pass using TDD (write failing test → fix → green full suite) and ledger each as `Final: fixed <finding> — <test name> RED→GREEN, suite <N>/<N>` (or ledger a `Final: Ruling:` if intentionally not changing). No second fix pass or re-review needed when covering tests and full suite confirm the fix.
   - **Minor:** ledger as `Final: minor (deferred): <one-liner>` and report under "Deferred minors".
4. **Finish:** before deleting the workspace, include exhaustive "Rulings I made" (with cost if wrong) and "Deferred minors" lists in your final message. Once clean and committed, remove this plan's workspace directory (leave sibling plan workspaces intact) and hand off to `superpowers:finishing-a-development-branch`.
