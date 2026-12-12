# Hardening Real Invariants

Part of `superpowers:writing-skills`. Use when baseline tests show an agent skipping a genuine safety, evidence, or correctness invariant under competing goals.

**Scope:** For output-shaping or omitted-field failures, use a positive recipe or template slot instead (see "Match the Form to the Failure" in `SKILL.md`). Reserve strict boundaries for real invariants where skipping causes silent defects.

## How to State an Invariant Clearly

1. **Name the exact boundary and observable check.** Say what must hold before moving on (e.g., "run the full test command on the current tree and confirm exit 0 before reporting pass").
2. **Close only observed failure modes.** If baseline testing (see [testing-skills-with-subagents.md](testing-skills-with-subagents.md)) shows a specific shortcut (such as treating a passing linter as a passing build), name that exact gap briefly in a table or bullet rather than adding a wall of hypothetical excuses.
3. **Keep tone calm and direct.** Plain, concrete criteria at normal volume outperform ALL-CAPS shouting, scolding tables, and "spirit vs. letter" rhetoric, which inflate context and trigger false positives.
4. **Match the frontmatter trigger to the decision point.** Trigger when the agent is about to take the risky action (e.g., `description: Use before claiming work is complete, fixed, or passing`).
