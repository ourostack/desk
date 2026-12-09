# Writing Effective Behavioral Guidance

Part of `superpowers:writing-skills`. Modern language models follow clear, specific, well-motivated instructions directly—older persuasion and pressure techniques (ALL-CAPS shouting, `"ABSOLUTELY MUST"`, `"No exceptions"`, mandatory ritual announcements, or artificial urgency) backfire by causing over-triggering, wasted turns, and brittle compliance.

## What Works on Modern Models

- **State the concrete rule and trigger clearly.** Specify the exact observable condition when a rule applies and what the verified outcome looks like.
- **Explain the real reason briefly.** A one-sentence rationale ("`git status` without `git fetch` compares against stale remote-tracking refs") lets the model generalize accurately to edge cases instead of mechanically pattern-matching.
- **Use positive recipes for output shape.** Describe what good output contains, in order, rather than listing prohibitions.
- **Put invariants in structure or code.** Move mechanical rules into linters, tests, hooks, or required fields rather than repeating warnings in prose.
- **Avoid artificial urgency and performative rituals.** Do not require agents to announce `"I'm using [Skill Name]"`, create per-item checklists for trivial steps, or treat every question as a mandatory workflow trigger.

## Quick Check

Before adding emphasis or a warning to a skill:
1. Did a baseline run actually fail without it?
2. Can a deterministic check, template slot, or concise positive recipe solve it instead?
3. Is the instruction written calmly at normal volume with an exact trigger condition?
