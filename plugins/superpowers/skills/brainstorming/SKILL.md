---
name: brainstorming
description: Use before designing or building new features, components, or behavior changes when intent, scope, or approach is unsettled
---

# Brainstorming

Clarify what your human partner actually wants and why before building. Understanding intent lets you resolve routine details cleanly without guessing wrong on the big choices.

## Triage First

- **Clear, self-contained request** ("make the icon cornflower blue"): just do it and report what changed.
- **Unsettled intent, scope, or approach**: inspect existing context first, then clarify only what actually changes what gets built.

## Inspect Before Asking

In an existing project or when given specs, files, or prior conversation, read the relevant code and artifacts first until you know how the area works today and what the change touches. Do not ask what the repo already answers or reopen settled decisions.

## Conversation & Alignment

- **If they gave a detailed request or spec:** summarize your understanding concisely (what, who, why, relevant findings, and any constraints or cheaper paths you spotted) and ask only about the biggest unsettled choice—or, if one sensible design is clear, present the short design directly for approval.
- **If the request is open-ended:** ask a focused question in plain language explaining what the answer changes. If they didn't ask for brainstorming by name, offer a light option to dive straight in with stated defaults.
- **Ask only questions that change what gets built.** Resolve routine process and implementation calls yourself, state them transparently as proposals they can correct, and keep moving. Match their vocabulary without process jargon.
- **Ground to cover as needed:** purpose, success criteria, goals/non-goals/anti-goals, constraints, prior art, and current state.
- **Lay out real approaches before writing up a design.** Present 2–3 concrete alternatives grounded in the codebase with tradeoffs and your recommendation (or explain why only one approach fits).
- **Show when visuals help.** Sketch layouts in text, or offer the visual companion (`visual-companion.md`) once when mockups, diagrams, or layouts are easier to judge visually.
- **Spikes.** A quick throwaway prototype is often the fastest way to settle an unknown. Keep spikes labeled throwaway; turning a spike into production work comes back through design agreement.

## Written Design

Size the document to the work: a concise short design for small changes, or a full design for larger projects. Cover intent, goals/non-goals/anti-goals, constraints, approaches considered and chosen, decisions made by the human, and what is left to implementation. If the request spans multiple independent projects, split them and handle one at a time.

**Location:** `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md` in a software repo, unless user or workspace preferences specify another path.

**Builder check (projects):** before handing over a full design doc, dispatch a fresh subagent with `builder-check-prompt.md` (or self-review if subagents aren't available). Fill in answers already known from the repo/conversation, settle minor calls yourself (marked as your calls), and surface only genuine human decisions in one focused message.

## Design Gate

Get agreement on the design before writing product code, scaffolding, installing dependencies, or starting implementation (unless the user opted out of design discussion, already granted go covering the design, or requested a throwaway spike). Once agreed, move to `superpowers:writing-plans` (unless the change is small enough to execute directly).
