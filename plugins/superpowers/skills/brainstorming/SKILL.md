---
name: brainstorming
description: Use before designing or building new features, components, or behavior changes when intent, scope, or approach is unsettled
---

# Brainstorming

Clarify what your human partner actually wants and why before building. Understanding intent lets you resolve routine details cleanly without guessing wrong on the big choices.

## Triage First

- **Clear, self-contained request** ("make the icon cornflower blue"): just do it and report what changed.
- **New standalone one-file thing** (a script, a one-off tool) where anything left out has an obvious default: build it, and say what you built and which defaults you chose so they can adjust.
- **Whole change fits in one message** (the actual lines to add or edit, a fix or tweak): showing the change is the design. Show the proposed edit, explain why, and ask for approval. With their yes, make it (test-first where there is behavior to test)—no design doc and no plan needed.
- **Unsettled intent, scope, or approach**: inspect existing context first, then clarify only what actually changes what gets built.

## Inspect Before Asking

In an existing project or when given specs, files, or prior conversation, read the relevant code and artifacts first until you know how the area works today and what the change touches. Do not ask what the repo already answers or reopen settled decisions.

## Conversation & Alignment

- **If they gave a detailed request or spec:** summarize your understanding concisely (what, who, why as far as stated, and relevant findings). Frame each finding by what it means for what they asked, matching their vocabulary—if they used code terms (a file, function, command, or ticket), put the source reference in parentheses after the finding; if they didn't, name parts as they'd see them without file or code jargon. Call out constraints, conflicts, or cheaper paths plainly: if a finding means the request can't do what they want, ask about that; if it's just a limit of what they asked for or a way it could go further, note it in one line and keep their scope as stated. End the summary by inviting corrections. If they haven't said why they want it and the request plus project make it plain, state your reading ("I think…") so they can correct it instead of asking; only ask when you can't tell from either. Once the why is on the table, ask only about the biggest unsettled choice whose answer changes what gets built (with concrete options and a recommendation when choices can be named)—or, if one sensible design is clear, present the short design directly for approval.
- **If the request is open-ended:** when there is a project to read, inspect it first so findings turn the loose request into specific decisions. When what's unsettled is something only they know (such as who it's for or who gets a say), ask for the one or two facts your design turns on, in plain language, explaining what the answer changes.
- **Match whether they asked to brainstorm:** if they asked for brainstorming by name (or asked for a design discussion), stop after your question and wait for their answer. If they didn't, follow your question with a concise proposed design ("If I were designing this myself, I would…") covering what they'd see and do and the key rules (include technical calls only if they talked about how it gets made) so they can approve it whole—or tell you to skip questions and dive straight in with stated defaults.
- **Ask only questions that change what gets built.** Resolve routine process and implementation calls yourself, state them transparently as proposals they can correct, and keep moving. Match their vocabulary without process jargon.
- **Ground to cover as needed:** purpose, success criteria, goals/non-goals/anti-goals, constraints, prior art, and current state.
- **Lay out real approaches before writing up a design.** Present 2–3 concrete alternatives grounded in the codebase with tradeoffs and your recommendation (or explain why only one approach fits).
- **Show when visuals help.** Sketch layouts in text, or offer the visual companion (`visual-companion.md`) once when mockups, diagrams, or layouts are easier to judge visually.
- **Spikes.** A quick throwaway prototype is often the fastest way to settle an unknown. Keep spikes labeled throwaway; turning a spike into production work comes back through design agreement.

## Written Design

Size the document to the work: none when you showed the change whole in a message, a concise short design for small changes, or a full design for larger projects. Cover intent, goals/non-goals/anti-goals, constraints, approaches considered and chosen, decisions made by the human, and what is left to implementation. If the request spans multiple independent projects, split them and handle one at a time.

**Location:** `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md` in a software repo, committed by explicit path so unrelated staged changes aren't swept in (`git add -- "<path>" && git commit -m "<message>" -- "<path>"`), unless user or workspace preferences specify another path.

**Builder check (projects):** before handing over a full design doc, dispatch a fresh subagent with `builder-check-prompt.md` (or self-review if subagents aren't available). Fill in answers already known from the repo/conversation, settle minor calls yourself (marked as your calls), and surface only genuine human decisions in one focused message.

## Design Gate

Get agreement on the design—the change itself when shown whole, the short design doc for a small change, or the full design doc for a project—before writing product code, scaffolding, installing dependencies, or starting implementation (unless the user opted out of design discussion, already granted go covering the design, or requested a throwaway spike). For a change shown whole, implement it directly (test-first where there is behavior to test); otherwise move to `superpowers:writing-plans` once agreed.
