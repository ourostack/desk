# Writing SKILL.md for Discovery

Part of `superpowers:writing-skills`: frontmatter, naming, description design, and token efficiency.

## Frontmatter & Structure

- Required YAML fields: `name` (max 64 chars; lowercase letters, digits, and hyphens only, matching the directory name, with no leading, trailing, or doubled hyphens) and `description` (max 1,024 chars; aim for ~100–220 chars since descriptions load on every turn).
- Write `description` in third person starting with `"Use when..."`, stating **only triggering conditions and symptoms**—never summarize the skill's workflow, or agents may act on the summary instead of reading the skill.
- Name skills by what they do (gerunds or concrete action names like `condition-based-waiting`, `root-cause-tracing`).

```markdown
---
name: skill-name-with-hyphens
description: Use when [specific triggering conditions and symptoms]
---

# Skill Name

[1-2 sentence core principle]

## When to Use / Skip
## Core Pattern or Workflow
## Quick Reference / Examples
```

## Description Examples

```yaml
# Bad: summarizes workflow (causes agents to skip reading the skill)
description: Use for TDD - write test first, watch it fail, write minimal code, refactor

# Bad: vague or trigger-sprawl
description: For async testing

# Good: crisp trigger conditions only
description: Use when tests have race conditions, timing dependencies, or pass/fail inconsistently
```

Include concrete search keywords (error messages, symptoms, tool names) without synonym sprawl. Keep triggers technology-agnostic unless the skill itself is technology-specific.

## Token Efficiency

Startup-injected skills load into every conversation, and on-demand `SKILL.md` files compete with conversation history once loaded (after compaction, Claude Code re-attaches invoked skills truncated at 20,000 characters):
- **Startup / bootstrap skills:** aim for `<500 words` (`wc -w path/to/skill/SKILL.md`).
- **On-demand `SKILL.md` files:** keep under 20,000 bytes (`wc -c path/to/skill/SKILL.md`).
- Move heavy reference material or conditional workflows into `references/` so agents read them fresh on demand, and link `--help` rather than repeating CLI flags inline.
- Write only what the agent would not know or do without being told; cross-reference sibling skills by name (`superpowers:test-driven-development`) instead of duplicating their steps or using `@file` links that force-load large files upfront.
