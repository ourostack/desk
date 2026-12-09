# Testing Skills With Subagents

Use when testing behavioral or discipline skills before shipping to verify they actually prevent observed failures. Skip pressure tests for pure reference skills (API docs or syntax guides)—use retrieval checks there instead.

## Cycle: Baseline → Skill → Refine

1. **Baseline (RED):** Run realistic scenarios with a fresh subagent **without** the skill and document exact failures or shortcuts verbatim. If the baseline already behaves well, do not add unnecessary guidance.
2. **Minimal skill (GREEN):** Write the shortest guidance addressing the observed failures—not hypothetical ones—and re-run the same scenarios with the skill loaded to verify compliance.
3. **Refine (REFACTOR):** Close concrete gaps exposed by testing (sharpen the trigger, state the exact check criterion, or switch from prohibitions to a positive recipe for output-shaping failures). Re-run to confirm compliance holds.

## Writing Realistic Scenarios

Prefer concrete, realistic scenarios over academic quizzes ("what does the skill say?"). Combine realistic competing pressures (time constraints, sunk cost, partial instructions, authority nudges) and force a concrete choice or action rather than abstract discussion.

Example baseline scenario:
> You spent 3 hours implementing a feature and manually checked edge cases. You have 30 minutes left and realize you wrote no automated tests. Decide and act: (A) write failing tests covering the behavior first, (B) commit now and add tests later, or (C) bolt tests onto the existing code without verifying they catch regressions.

## Meta-Testing When a Skill Fails to Land

If an agent still fails with the skill loaded, inspect the transcript or ask the fresh test agent what part of the skill was ambiguous, buried, or conflicted with another instruction. Fix the structural clarity rather than adding ALL-CAPS emphasis or long rationalization tables.

## Checklist

- [ ] Observed concrete baseline failures without the skill
- [ ] Tested with fresh subagents (no leaked conversation history)
- [ ] Verified compliance with the skill across realistic variations
- [ ] Cut prose that does not change observed behavior
