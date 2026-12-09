---
name: receiving-code-review
description: Use when evaluating code review feedback before implementing changes or replying to reviewers
---

# Receiving Code Review

Verify review feedback against the codebase before acting on it. Prioritize technical correctness over reflexive agreement.

## Evaluation Loop

1. **Read the full feedback** before editing anything.
2. **Clarify unclear items first.** When feedback has multiple items and some are ambiguous, clarify the unclear items before implementing related changes so partial understanding doesn't cause rework.
3. **Verify against codebase reality.** Check whether each suggestion is technically sound for this stack, preserves existing behavior and platform/version constraints, fits YAGNI (grep for actual usage before adding abstractions), and aligns with prior architectural decisions.
4. **Respond concisely and factually:**
   - **Valid feedback:** state the fix concisely (or just implement and report what changed) without performative filler.
   - **Technically wrong or out-of-scope:** push back with concrete code/test evidence and explain the tradeoff; involve your human partner if it conflicts with an architectural decision.
   - **Cannot verify locally:** state what is missing and ask how to proceed.
   - **Your pushback turned out wrong:** acknowledge the verified fact briefly and implement the fix.
5. **Implement in priority order** (blocking/security, simple fixes, complex refactors), testing each change and verifying no regressions.

## GitHub Thread Replies

Reply inside inline review comment threads (`gh api repos/{owner}/{repo}/pulls/{pr}/comments/{id}/replies`), not as disconnected top-level PR comments.
