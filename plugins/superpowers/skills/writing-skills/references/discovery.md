# Writing SKILL.md for Discovery

Part of `superpowers:writing-skills`: frontmatter, naming, description design, and token efficiency.

## Frontmatter & Structure

- Required YAML fields: `name` (lowercase letters, digits, hyphens; <=64 chars, matching directory) and `description` (<=1024 chars; aim for ~100–220 chars since descriptions load on every turn).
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

Frequently-loaded skills compete with conversation context on every turn:
- Target <150 words for startup/always-on skills and <500 words for ordinary skills where practical.
- Link `--help` or companion reference files rather than repeating CLI flags or long reference tables inline.
- Cross-reference sibling skills by name (`superpowers:test-driven-development`) instead of duplicating their steps or using `@file` links that force-load large files upfront.
