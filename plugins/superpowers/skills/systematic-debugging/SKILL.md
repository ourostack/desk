---
name: systematic-debugging
description: Use when encountering a bug, test failure, or unexpected behavior before proposing fixes
---

# Systematic Debugging

Find and confirm the root cause before changing code. Patching symptoms without understanding the cause creates regressions and wastes cycles.

## Root Cause Investigation

Before proposing a fix:

1. **Read the full error and stack trace.** Note exact file paths, line numbers, error codes, and warnings.
2. **Reproduce reliably.** Identify the exact trigger and confirm whether it fails deterministically. If you cannot reproduce it, gather more data rather than guessing.
3. **Check recent changes.** Inspect `git diff`, recent commits, dependency or config updates, and environment differences.
4. **Instrument component boundaries.** In multi-component systems (CI → build → signing, API → service → DB), log what enters and exits each boundary and run once to isolate the failing layer before diving into code.
5. **Trace data backward.** When an error occurs deep in a call stack, trace the invalid value back to its origin and fix at the source (see `root-cause-tracing.md`).

## Pattern Analysis & Hypothesis Testing

- **Compare against working code.** Find a working sibling in the same codebase, read the reference completely, and list every difference (dependencies, config, state assumptions).
- **Test one hypothesis at a time.** State the expected cause clearly ("X causes Y because Z"), test with the smallest single-variable change, and verify before stacking edits. If you don't understand a behavior, say so and investigate further.

## Fix & Verify

1. **Write a failing reproduction test** first (`superpowers:test-driven-development`).
2. **Implement a single focused fix** targeting the root cause—no bundled refactoring.
3. **Verify fresh output** (`superpowers:verification-before-completion`): the new test passes, the project suite passes, and the original symptom is gone.

## When Fixes Keep Failing

If 3 fix attempts fail or each fix exposes new coupling elsewhere, stop patching and question the underlying architecture. Surface the structural mismatch to your human partner before trying a fourth fix.

If systematic investigation shows the issue is genuinely environmental or external, document what you checked and add targeted handling (retry, timeout, clear error, or diagnostic logging).

## Supporting Techniques

- **`root-cause-tracing.md`** — trace invalid values backward through the call stack
- **`defense-in-depth.md`** — add layered validation after fixing the root cause
- **`condition-based-waiting.md`** — replace arbitrary sleeps with condition polling
