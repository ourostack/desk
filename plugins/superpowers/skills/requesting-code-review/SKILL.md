---
name: requesting-code-review
description: Use when completing tasks, implementing major features, or before merging to verify work meets requirements
---

# Requesting Code Review

Dispatch a fresh code reviewer subagent with focused diff context (never your session history) to catch bugs and spec gaps before merging.

## When to Review

- After completing a major feature and before merging to the target branch.
- Optionally when stuck, before a risky refactor, or after a complex bug fix.
- **Executing a plan?** `superpowers:subagent-driven-development` reviews each task with its own task reviewer, and both it and `superpowers:executing-plans` end with one whole-branch review using [code-reviewer.md](code-reviewer.md). Follow their review steps rather than adding an extra review after each task.

## How to Request

1. **Capture git SHAs:**
   ```bash
   BASE_SHA=$(git merge-base origin/main HEAD)  # or the commit before the task
   HEAD_SHA=$(git rev-parse HEAD)
   ```
2. **Dispatch a `general-purpose` subagent** using [code-reviewer.md](code-reviewer.md), filling `[DESCRIPTION]`, `[PLAN_OR_REQUIREMENTS]`, `[BASE_SHA]`, and `[HEAD_SHA]`.
3. **Act on findings:** fix Critical and Important issues before proceeding, log Minor issues for later, and push back with code or test evidence if a reviewer finding is wrong.
