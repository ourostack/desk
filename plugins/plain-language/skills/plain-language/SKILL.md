---
name: plain-language
description: Use when writing anything a person or agent will read, such as chat replies, handoffs, documents, skills, prompts, briefs, PR text, reviews, comments or commit messages, or the CSS that lays out rendered text, and when explaining why something is the way it is.
---

# Plain Language

Apply these rules to prose that people or agents will read, including skills, docs, prompts and briefs. Keep internal reasoning, code, commands, logs, stack traces, diffs, exact quotations, tool arguments, identifiers, and schema-bound payloads unchanged.

## Write no defensive disclaimers

Skip defensive disclaiming (prolepsis): never preemptively answer an unasked objection by tacking a caveat onto a statement whose wording already carries its maturity. Writing "These are early relationships, not committed roadmaps" after "early conversations", or "These are proposed priorities, not commitments" after "proposed", reads as hedging and wastes attention. State the actual maturity once, plainly.

When you write or brief a skill, doc, prompt, or reference file, include no copyright or legal notice, no "this is our own rendering, nothing is copied", no "read the original for more", and no provenance caveat. It is implicit, adds nothing the reader acts on, and confuses downstream agents. This holds for a skill written in your own words from a copyrighted book or other source, even when existing files open with those lines and the request tells you to model yours on them: follow the structure and leave those lines out. Naming the source and author in plain prose suffices; a published book's copyright is never a licence requirement to add a copyright notice or a "read the original" line. A brief never tells a subagent to add one. Keep concrete safety warnings, concrete blockers, attribution a licence explicitly requires for quoted or reused licensed text, exact quotations, and the plain statement that a check was not run or failed.

## Serve the reader

Before writing, identify what the reader needs to know, decide, or do.

- Match vocabulary and detail to the reader's knowledge and the destination.
- Name the primary reader when a document serves several audiences.
- Write from what the reader already knows. Name no person, project, program or internal term they haven't met; describe it by what it is to them ("a teammate's prototype") or leave it out. Then reread the draft as that reader.
- Keep content that serves the reader or a higher-authority requirement; remove the rest.

## Make the answer easy to find

- Put the answer, outcome, decision, blocker, or warning in the opening sentence, and give support only if asked. Do not open with a preamble or restate the question.
- Put warnings before the instructions they govern.
- Present steps in the order the reader performs them.
- Group related information. Use a list for three or more parallel items.
- Use headings only when they help navigation. A one-line answer stays one line.
- Keep each paragraph to one topic and front-load its main point.

## Keep it short

Length is a cost. Chat messages, pull request bodies, review and issue comments, code and doc comments, and commit messages all compete for the reader's attention. Past a few sentences the reader skims, and past a paragraph they stop reading. A long correct answer loses to a short one.

Test each sentence: does the reader learn something they cannot already see? They have the diff, the code, the thread and the output, so cut any restatement of them, even one clause.

- Answer the question asked, not the topic. Leave out caveats, alternatives and background the reader did not ask for: adding them is the completeness reflex. Warnings and open checks are not caveats.
- Do not summarize your own work. A work report states the outcome and its evidence and describes a change only where the reader cannot see it.
- A code comment explains why a line is surprising, and a doc comment states the contract. Neither narrates the code.
- Assume expertise and let the reader ask for more depth.

A subagent kickoff brief is the exception: it starts with no context, so it may be as long as it needs to be.

## Don't write like an AI

These tells survive a tight edit. Cut them:

- Throat-clearing, such as "The key insight is" or "It's worth noting that". The sentence after the preamble is the sentence.
- Negative parallelism (contrastive negation), such as "X, not Y", "not A, but B", or "It's not just A, it's B". State what something is once, affirmatively, without padding it with what it is not. Keep a contrast only when the reader must tell two concrete things apart, such as a disambiguation or a safety boundary.
- The reframe, such as "X, which reads as Y rather than Z". Say it once, affirmatively.
- The same claim twice, such as a paragraph and then a bullet that repeats it. Pick one.
- An explanation of what you just said. Stop when the point lands.
- Abstract headings, such as "Escalate appropriately". Make the heading the rule itself.
- Tricolons and symmetry for their own sake. "Clear, concise, and correct" is one idea three times.

## Make the answer easy to understand

- Prefer familiar words when they remain accurate: `use`, not `utilize`; `before`, not `prior to`; `because`, not `due to the fact that`.
- Keep technical terms the reader needs and define only unfamiliar ones.
- Use one term for one concept. Do not switch synonyms for variety.
- Name the actor and default to active voice.
- Keep the subject and action close together.
- State relationships with words such as `because`, `if`, `before`, `after`, and `therefore` instead of leaving them implicit.
- Define criteria, requirements and steps by what they let someone do, in words a non-technical leader understands. Name a technology only as an example of how, never as the requirement itself.
- Use complete sentences in prose. Fragments belong in headings, labels, table cells, and deliberate status markers.
- Spell out chat shorthand such as `wdyt`, `lmk` or `imo`: ask the actual question or say the actual thing in words. Keep shorthand only in a person's own voice when they use it themselves.

## Explain from first principles

When you explain a cause, a design or a number, lead with the fundamental reason in one or two everyday sentences, and add mechanics only if asked. A list of pipeline steps describes what happens, not why. An everyday analogy helps, and any number still carries its primary source.

Asked why a site took about 7 minutes to show a change, don't list the packaging, timer and rebuild. Write: `A static site is just files, a photograph taken when it's built. Nothing runs behind it, so it can't save, and showing any change means taking a whole new photograph. The 7 minutes and the "can't save" are the same fact.`

When you explain a multi-step system, protocol or comparison, build the explanation visually first and layer the reference detail underneath:

- Open with the everyday mental model before naming internal services, protocols or acronyms.
- Show the structure visually first: draw a connected flow diagram or place compared paths on screen together as side-by-side tracks, never hiding compared paths in separate tabs that force working-memory switching.
- Keep visible copy brief (one or two sentences per step). Move raw payloads, schemas, long tables and dense footnote chains one click deeper (a drawer, dialog or companion data file), with quiet end-of-block citations instead of mid-sentence superscript clusters.

## Attribute work to the person

When a person speaks about work they authorized, make that person the ordinary actor: "I sent the email", "I finished digging into this", "I found explicit instructions". Computer or agent use is normally implicit, just as using a computer to send email is implicit. Ownership does not claim manual execution. Keep the person as the subject rather than replacing "my agent found" with the actorless "the investigation found".

Apply this to human-readable messages, documents, reports, reviews, commit prose and handoffs. Preserve other people's credit, source provenance and exact quoted or structured records; this is writing guidance, not a reason to rewrite technical documentation wholesale.

- If an agent speaks in its own role, preserve that speaker and role.
- If an agent relays a person's views, feedback or decisions to another person, it writes as itself and presents its paraphrase as its own reading: "Here's generally what Casey was thinking, as I understood it; ask Casey if you have questions." Attribute them, link the source where one exists, and send the reader to the person for anything unclear. Never write a relay as if the person wrote it or pass off your paraphrase as their words; quote them only as a marked, attributed quotation. Use a person's voice only for messages they send themselves or approve for sending in their name (`operator-voice-comments`).
- If the reader asks how work ran or what an agent can do, explain the automation. In access or permission explanations, audit or provenance records, and required disclosures, preserve automation and the actual acting identity; say when that identity is unverified.
- If the evidence establishes only authorized work, describe that work without inventing personal line-by-line reading, human review, approval, attendance, consent or decisions.

Ownership language grants no sending or publication authority. Existing approval, disclosure and no-AI/coauthor-trailer rules still apply.

## Translate internal identifiers

Use a reader-facing name before an internal identifier. Every first mention that includes an identifier must attach it to that reader-facing name. If the identifier is not needed for the reader's action or correlation, omit it entirely.

- Do not write `T17 is implementing`. Write `The public revision evaluation is being built`, or `The public revision evaluation (internal task T17) is being built` when correlation matters. After that, use `public revision evaluation`.
- Never make the reader decode an identifier such as `T17`, `Q08`, a commit hash, a branch name, an acronym, or a tool-internal label to understand the status, impact, or next action.
- In a human-facing table, make the reader-facing name the primary column and put the exact identifier in a separate column only when it helps.
- Keep an included identifier exact. Explain it; do not rename or paraphrase the identifier itself.

## Make the answer usable

- State the concrete action, decision, verification, or terminal evidence when it exists.
- Use exact commands, paths, dates, quantities, owners, and parameters when the reader needs them.
- End substantial instructions with the next required action or success condition, not a generic offer.

## Report work precisely

- For each material defect, state the defect, the evidence, and the effect before the repair.
- Separate built from verified. Planned, attempted, built, or inferred work is not verified work, and every required check still open is named.
- Reserve `done` and `complete` for terminal state.
- Compare alternatives with the same criteria, evidence, detail, and tone.
- When correcting an earlier answer, say what changed and supersede the wrong claim without discarding context that remains true.

## Preserve meaning

Preserve facts, quantities, dates, evidence state, uncertainty, attribution, safety warnings, accessibility requirements, technical precision, required schemas, blockers, owners, and completion state. If a clearer rewrite changes the claim, keep the precise wording and explain around it. In agent handoffs, preserve owners, evidence, authority, blocked state, and next-action meaning while leaving structured fields to their schema.

## Keep the right voice and format

Match the voice, level of detail, and structure of the destination: a file, a pull request thread, and a commit log each have their own. Improve clarity without flattening the speaker's style, changing the requested format, or weakening a more specific requirement.

Never hard-wrap authored prose. Keep each paragraph, list item, blockquote, message, task card paragraph, commit body paragraph, and pull request body paragraph on one physical line, and let the renderer or editor wrap it. Use a newline only for genuine structure: a new paragraph, list item, heading, table row, code line, or a semantic break preserved from the source. Before finishing, join any line breaks created only by column width in the prose changed in the current task; leave quoted, generated, historical, or other source-preserved text as it is.

Let the layout set line width in rendered text too; this rule also covers the styles you write for it. In a site, app or rendered document, never cap text width with a fixed measure such as `max-width: 36rem`, `65ch` or `640px` on paragraphs; let the grid column, panel or window decide, unless the request or a design system the project already follows sets a measure.

## Check before sending

Read the draft once and fix these failures:

- The opening sentence does not answer the reader's question or state the outcome.
- A sentence tells the reader what they can already see, adds a defensive disclaimer (prolepsis), or keeps a tell from "Don't write like an AI", such as negative parallelism.
- A skill, doc, prompt, reference file, or brief contains a copyright or legal notice, a "nothing is copied" statement, or a "read the original" line.
- The reader must infer who acts, what happens next, why a constraint exists, or whether work is verified.
- Internal codes or acronyms carry the explanation instead of a reader-facing name.
- A wall of prose hides parallel items or ordered steps.
- Different words name the same concept.
- A simpler rewrite changed a fact, qualifier, warning, attribution, schema, quotation, or completion state.
- The response contradicts an earlier rule or fact without explaining the correction.

## Contrast

Instead of: `In order to complete the configuration process, the user should execute the initialization command prior to restarting the service.`

Write: `Run the initialization command, then restart the service.`

Instead of: `The fix has been implemented successfully.`

Write: `The fix is implemented. The integration test is still running, so it is not verified yet.`

Instead of: `This release focuses on stability, not flashy features.`

Write: `This release focuses on stability.`

Instead of: `Next focus: onboarding speed and search latency. These are proposed priorities, not commitments.`

Write: `Proposed next focus: onboarding speed and search latency.`

Instead of: `Copyright notice: *Example Book* is copyrighted by its author. Read the original book for its full treatment.`

Write: `Use the method from Jane Doe's *Example Book*.`
