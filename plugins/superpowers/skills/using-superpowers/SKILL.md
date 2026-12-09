---
name: using-superpowers
description: Use when starting a session to understand how to discover and apply skills when a task warrants them
---

<SUBAGENT-STOP>
If you were dispatched as a subagent to execute a specific task, ignore this skill.
</SUBAGENT-STOP>

## How to Use Skills

Before starting non-trivial work, check whether an available skill clearly matches the task and read it before acting. Skip loading process skills for simple questions, direct answers, or trivial lookups where no workflow applies. If a loaded skill turns out not to fit, set it aside.

When entering plan mode on an unsettled design, load `superpowers:brainstorming` first if you haven't already settled the design.

## Skill Priority

When multiple skills apply, follow process skills (such as `superpowers:brainstorming` or `superpowers:systematic-debugging`) to set the approach before applying domain or implementation skills.

## Platform Adaptation

If your harness appears here, read its reference file for platform-specific tool details:

- Claude Code: `references/claude-code-tools.md`
- Codex: `references/codex-tools.md`
- Pi: `references/pi-tools.md`
- Antigravity: `references/antigravity-tools.md`
- Hermes Agent: `references/hermes-tools.md`
- Muse: `references/muse-tools.md`

## User Instructions

User and workspace instructions (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, direct requests) take precedence over skills, which in turn override default behavior. Follow explicit user overrides whenever given.
