# Skill Authoring Best Practices

Concise authoring decisions for effective agent skills (adapted from Anthropic's Agent Skills guidelines).

## Core Principles

### Concise is key
The context window is shared across the system prompt, conversation history, all skill descriptions, and user requests. At startup only skill metadata (`name` and `description`) loads; `SKILL.md` loads on trigger, and reference files load only when referenced.

Assume modern models are already capable. Challenge every paragraph: does the model really lack this knowledge, and does this explanation earn its token cost?

### Match degrees of freedom to task fragility
- **High freedom (principles & heuristics):** multiple valid approaches; judgment depends on context (e.g., code review).
- **Medium freedom (templates or parameterized scripts):** a preferred pattern exists with safe customization points.
- **Low freedom (exact scripts & commands):** fragile, error-prone, or consistency-critical operations (e.g., migrations).

### Test across target model tiers
Validate skills on the model tiers that will actually run them (fast/economical, balanced, and frontier reasoning models). Avoid over-explaining for capable models while ensuring concrete triggers and outputs stay unambiguous on lighter models.

## Structure & Progressive Disclosure

- **Frontmatter:** `name` (lowercase letters, digits, hyphens; <=64 chars, matches directory) and `description` (<=1024 chars, third person, concrete trigger conditions only—never summarize the skill's workflow).
- **Keep `SKILL.md` focused (<500 lines):** put domain reference material, schemas, and scripts in sibling files (`references/`, `scripts/`) one level deep—avoid deeply nested reference chains.
- **Add a short table of contents** at the top of reference files over ~100 lines so agents can jump to the relevant section.
- **Use forward slashes** in paths (`scripts/helper.py`, never backslashes).

## Content & Workflow Patterns

- **Avoid time-sensitive information:** do not embed dates, incident narratives, or "before/after date X" branches that rot; move deprecated notes out or delete them.
- **Use consistent terminology:** pick one term per concept across the whole skill.
- **Don't offer bloated option menus:** provide a clear default and note escape hatches only when needed.
- **Use positive output templates and concrete examples** for formatting or structured outputs instead of prohibition walls.
- **Build feedback loops** for fragile operations: validate -> fix errors -> re-validate using deterministic scripts or linters whenever possible.

## Skills with Executable Code

- **Solve, don't punt:** scripts should handle predictable errors explicitly with actionable messages rather than silently failing or dumping raw tracebacks.
- **Provide utility scripts** when deterministic execution is more reliable and cheaper than regenerating code every turn (e.g., validation, parsing, formatting).
- **Create verifiable intermediate outputs** (e.g., structured JSON plans validated before applying destructive batch changes).
- **Document required packages and MCP tools** explicitly; never assume unbundled tools are installed.

## Evaluation-Driven Iteration

1. Identify concrete baseline failures on realistic tasks before writing prose.
2. Write minimal guidance addressing those specific failures.
3. Observe how fresh agents navigate the skill (whether they trigger accurately, read needed references, and skip unneeded ones) and cut anything that adds noise without improving outcomes.
