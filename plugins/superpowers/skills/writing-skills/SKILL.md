---
name: writing-skills
description: Use when creating, editing, or testing agent skills before deployment
---

# Writing Skills

Treat skill authoring like empirical engineering: observe how an agent actually fails without the skill, write minimal targeted guidance that fixes that failure, and verify the behavior improves.

Personal skills live in your runtime's skills directory (`${CLAUDE_CONFIG_DIR:-~/.claude}/skills/` on Claude Code, or `~/.agents/skills/` as a cross-runtime alias for Codex, Copilot CLI, and Gemini CLI; see `../using-superpowers/references/`).

For additional authoring guidelines, see [references/anthropic-best-practices.md](references/anthropic-best-practices.md).

## When to Create a Skill

Create a skill for reusable techniques, patterns, tools, or references that are non-obvious and apply across projects. Do not create skills for one-off incident narratives, project-specific rules (put those in `AGENTS.md`/`CLAUDE.md`), or mechanical checks better enforced by code, linters, or tests.

## Structure & Organization

```text
skills/<skill-name>/
  SKILL.md            # Main concise guide
  references/         # Optional heavy reference (100+ lines)
  scripts/            # Optional reusable scripts
```

- Keep `SKILL.md` concise and self-contained for principles, patterns, and short examples (<50 lines); split heavy API docs or reusable scripts into sibling files.
- Invoke bundled scripts via their interpreter (`bash scripts/tool.sh`, `node scripts/tool.js`) rather than bare paths, because some packagers strip executable bits.
- Use one strong, runnable example in the most relevant language instead of multi-language boilerplate.
- Never write incident narratives ("In session YYYY-MM-DD, we found...") or defensive boilerplate.

## Frontmatter & Discovery

YAML frontmatter requires `name` (lowercase letters, digits, and hyphens only—no leading, trailing, or doubled hyphens; <=64 chars, matching the directory name) and `description` (`description` max 1024 chars, ideally compact because it loads on every turn).

Write `description` in third person stating **only when to trigger** ("Use when...")—never summarize the skill's workflow, or agents may follow the summary and skip reading the skill. See [references/discovery.md](references/discovery.md) for naming, keywords, token budgets, and cross-referencing.

If a non-obvious decision genuinely benefits from a diagram, check [references/flowcharts.md](references/flowcharts.md). Skip flowcharts that only restate prose.

## Match the Form to the Failure

Classify the baseline failure before writing guidance—the wrong form backfires:

| Baseline failure | Right form | Wrong form |
|---|---|---|
| Skips a real invariant under competing pressure | Clear boundary + concrete check criteria + brief why (see [references/bulletproofing.md](references/bulletproofing.md)) | ALL-CAPS shouting, pressure boosters, or soft "consider..." hints |
| Output has the wrong shape (bloated, buried verdict, wrong order) | Positive recipe stating what the output IS, in order | Prohibition lists ("don't restate", "never narrate") |
| Omits a required field | Structural slot or required field in the template | Prose reminders near the template |
| Behavior depends on context | Explicit conditional keyed to an observable predicate | Unconditional rule + vague "unless it matters" clauses |

Avoid ALL-CAPS pressure language ("ABSOLUTELY MUST", "1% chance", "IRON LAW") and sprawling rationalization tables: on modern models they cause over-triggering, waste tokens, and add brittleness. State the invariant, its trigger, and its concrete verification criterion plainly at normal volume (see [references/persuasion-principles.md](references/persuasion-principles.md)).

## Empirical Testing (RED → GREEN → REFACTOR)

Test behavioral skills before shipping rather than assuming prose works:

1. **Baseline (RED):** Run a realistic scenario with a fresh subagent without the skill (or before your edit) and record the exact failure. If the no-guidance control already succeeds cleanly, don't add guidance.
2. **Minimal skill (GREEN):** Write the shortest guidance targeting that observed failure and re-run the scenario to confirm compliance.
3. **Iterate (REFACTOR):** Close concrete gaps exposed by testing and cut anything that doesn't move behavior.

For wording changes, micro-test with fresh single-shot contexts (5+ reps per variant plus a no-guidance control) and manually inspect flagged outputs—automated regexes miscount template echoes. See [references/testing-skills-with-subagents.md](references/testing-skills-with-subagents.md) for full test design.

## Pre-Deploy Check

- Frontmatter follows the Agent Skills spec (`name` uses only lowercase letters, digits, and single non-edge hyphens, <=64 chars, and matches folder; concise `description` starts with "Use when...", max 1024 chars).
- Guidance uses positive recipes for shaping tasks and calm, concrete criteria for invariants—no ALL-CAPS boosters, history narratives, or redundant tables.
- Verified against realistic baseline/after scenarios (or retrieval tests for pure reference skills).
