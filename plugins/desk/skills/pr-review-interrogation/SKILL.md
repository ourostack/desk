---
name: pr-review-interrogation
description: Use when challenging a new abstraction, helper, or pattern in a PR, or answering provenance questions about what a diff actually changed. Not for routine style findings.
---

# pr-review-interrogation

Do not accept a PR's own framing as evidence. Doc-comments, commit messages, PR descriptions, and consumer code are subjects of review, not proof.

## Rule 1 — Diff-first for provenance questions

Start every provenance answer with `git diff <merge-base>..<branch> -- <path>` (usually `origin/main` or the task's `base_branch`), not consumer code, commit messages, or descriptions. Consumers may read a subset of fields or a same-named type in another namespace, and individual commit messages miss later reverts.

**Same-named types:** grep all types sharing the name, inspect each candidate's namespace, fields, and usage scope, distinguish the shared/storage shape from narrow projections, and state which candidate is in scope before answering.

Lead your answer with the exact diff result and cite commits only as supporting narrative.

## Rule 2 — Prove novelty for new abstractions

When a PR adds a helper, abstraction, or shared-surface pattern, verify it earns its keep independently of the author's rationale:

1. **Count and sample existing callers.** Grep call sites of the surrounding shared class/method and read 3–5 representative callers to see how they already handle the same category of problem (error mapping, retry, telemetry, batching).
2. **Test novelty.** Articulate in one sentence what this PR needs that existing patterns genuinely cannot cover. If an established pattern works, recommend aligning with it rather than adding a sibling helper.
3. **Check doc-comments.** A valid helper's comment explains what it does on its own, not why it diverges from neighboring callers ("we kept this separate because other callers rely on X" is a smell to investigate by reading the sibling pattern).

When a doc-comment justifies by contrast or an answer only restates what the code does, run the diff or caller walk and answer from that evidence instead.
