---
name: visual-proof
description: Checking a page against its data or design, including whether it lists everything or uses the right colour tokens? Load this skill before reading any of the files, opening the page or running a comparison. Use before you send, show, attach or caption any screenshot, capture, image, mockup, recording or rendered page (in chat, a pull request, a report or an update), including one someone else made, before checking or reviewing how output looks (alignment, spacing, clipping, contrast, counts), and whenever work changes something a person sees. When a person asks to see a screen, page or mock, load `live-ui-iteration` first.
---

# Visual proof

## Measure what a check can measure

Never check by eye what code can measure: alignment, spacing, clipping and overflow, contrast, colours against the design tokens, counts, and text against its source. Write the check as code (a script, a test, a lint, a layout assertion in the renderer), run it, and report its output; agents are unreliable at this by eye, and a script gives the same answer every run. Pair visual captures with deterministic DOM assertions verifying that adjacent surfaces agree with the same underlying source and that human-facing copy contains no leaked protocol tokens, unrendered Markdown or broken labels. Keep the check where the next change will run it, such as the repository's tests or CI. Look by eye only for what no check can judge: whether the screen makes sense, feels right and matches the intent. The same goes for briefing another agent: never ask it to eyeball what a check can measure.

## Asked to see a screen? Send the page

When a person asks to see a screen, page or mock, even only to look, or is giving feedback on one, load `live-ui-iteration` and give them the page running. Captures alone aren't enough there; when they only want to look, it says to send captures with the links, and to show the screen's own flaws rather than fix them.

## Look before you show

Look at what you show before you show it. Before handing a person a capture, mockup, screenshot or rendered page, open it at full size and inspect it as they will: content cut off or covered, an alarming or wrong status colour, demo-only or placeholder text, a stale label, shortcut or number, anything that contradicts your claim. Run the measurable checks above first. When there is a reference (an approved mockup, a canonical image, the previous capture), compare against it side by side yourself.

Before writing the caption, ask: **What will the audience take away, and does the whole image support it?** If the checks and full view support that conclusion, hand it over with the requested caption.

If a flaw could mislead the audience, lead your reply with what's wrong, where it is and what they could miss or misunderstand. Don't caption or send that version for presentation, even if the person supplied it. Fix what they would catch, capture again, and only then show it. If you can't make the fix, say what needs to change instead.

### Cold-reader check for explainers and complex surfaces

Layout, token, contrast and unit checks prove rendering, not understanding. The agent that built the surface already holds the mental model in context, so it cannot judge clarity on its own. Before delivering an explainer, guide, architecture walkthrough or dense comparison, give a fresh agent with zero prior brief only the rendered screenshots and visible text and have it answer three checks as a first-time reader:

1. Can you state what the system is from the first screen without decoding jargon?
2. Can you follow the core flow visually without flipping tabs or wading through paragraphs?
3. Where does the screen feel heavy, noisy or out of order?

Fix every failure before delivery; passing automated layout or accessibility checks never waives this check.

## Capture it

Capture visual proof by default whenever work touches something a person sees: a screen, a setting before and after a change, an agent's reply, a refusal, an error, a result. The rule follows what the work touches, not what it is called ("spike", "look into", "review"), and a brief's silence never waives it. Capture as you go, at each stage, including working or doing logs and intermediate milestones such as pull request opened, reviewed, or merged states. When a milestone claims a rendered, installed, merged, rollout or other consumer-visible state, capture that real result, not a terminal success line. It supplements rather than replaces tests, logs and system-of-record readback. Capture only the relevant bounded view, never secrets or sensitive/private content; if capture is impossible, record why and use the strongest safe alternative. Nonvisual work gets no artificial screenshots. Put the proof inline where the reader looks (the pull request body, milestone report or delivery message), not only as a link to an artifact; for an agent-side change, the agent's actual reply or the command output showing the changed behaviour is the proof. Run the scenario on synthetic data, never on the human's own real data or account ("Offline evals on synthetic data, online evals from counts") and never on real data that would expose colleagues or customers.

On a Mac, start the capture browser with your real `HOME` and a temporary profile folder, in script files too. Give a made-up `HOME` only to the program you're testing: a browser started with one can open a "Keychain Not Found" dialog on the person's screen, and its default button resets their keychain. When the person asks for another `HOME`, or what you're checking needs one, use it: first tell them, in a message before you run it, that the dialog may open and not to press Return, then take the picture.

Every picture says what to notice. Give each one a short caption: where to look, and what changed or what it proves, in plain words. For example: "Bottom card: a reply in the thread now notifies you; before, only @mentions did." Draw the box, arrow or highlight on the exact region the caption names, so the reader never has to hunt for it; a raw screenshot with only a prose note ("see xyz") is not proof. Use detail crops to highlight specific regions alongside a privacy-safe full-window or surrounding-context capture whenever adjacent surfaces share state, attribution or layout. A picture without a "what to notice" caption isn't proof.

When a person asks for something visual (a brief, meeting prep, a report), deliver real screenshots, recordings or primary artifacts of the real thing, each marked as above. Never generate a synthetic explainer graphic, infographic or poster in their place. That includes an HTML or SVG card that puts text in boxes, fake window chrome (macOS traffic lights, a drawn terminal frame) and a stylized mockup slide: visual proof of a running app, CLI or system is a live screenshot or recording of it, with privacy-safe synthetic data through the real renderer when needed. A design mockup is a different deliverable, made only when a person asks for a mockup, and is never offered as proof. When no real capture is possible, say so and give the blocker; do not fabricate a substitute. Pair each visual with a few short, scannable lines; a wall of text goes unread.

## Full-window cross-surface proof and real data flow

- **Show surrounding surfaces together:** Pair detail crops with a privacy-safe full-window or surrounding-context capture showing every adjacent surface that reads the same state or shares the viewport (for example, a chat thread beside an activity sidecar). A single-panel crop hides contradictory attribution, sibling-control overlap and container-edge clipping across panes. Keep crops bounded to exclude private content while keeping every neighbouring surface in the same flow visible.
- **Drive proof through the real engine and store path:** Feed privacy-safe synthetic events through the real engine and store into the real renderer. A hand-authored projection JSON or single-panel UI mock tests isolated rendering only and cannot prove engine-to-view consistency or cross-surface agreement; state that limit explicitly and run the real synthetic engine-to-view flow before calling the behavior verified.
- **Pair captures with deterministic DOM invariants:** Run deterministic DOM assertions on that same privacy-safe synthetic render to verify that all visible surfaces agree with the same underlying source (attribution, counts and status) and that human-facing surfaces show clean copy free of leaked protocol IDs, unrendered Markdown syntax or broken labels. Keep those assertions in the repository's tests.

## Privacy-safe rendered proof

If a real capture would expose private messages, identities, customer data or secrets, do not upload it. Reproduce the changed surface by feeding safe, owned, made-up events through the real engine, store and product renderer in an isolated fixture or test account already authorized for this work, then capture a full-window or surrounding-context view alongside any detail crops. Use a tighter crop to exclude private content only when it still shows every surface involved in the claim. Check the pixels and metadata before sharing; do not copy private content into fixtures.

Label the inline capture `Synthetic-data capture` and state what it demonstrates and what it does not: for example, “Synthetic-data capture: the changed renderer with made-up entries; does not verify private account integration.” Keep test/log evidence for behavior outside that scope. A drawing, AI-generated mock, reconstructed screenshot or screenshot of a different implementation is not proof of the running product. A manually authored projection mock tests isolated rendering only and cannot prove engine-to-view consistency or cross-surface agreement. A synthetic render cannot prove a private live run, installed state, merge or rollout.

If neither a safe bounded capture nor a real synthetic-data render is possible, record the reason and the strongest safe alternative, but do not call the visual claim verified. PR creation and readiness remain subject to [`pr-surface-hygiene` PSH-010](../pr-surface-hygiene/SKILL.md#psh-010--visual-proof-blocks-creation-and-readiness); a visible change stays blocked rather than acquiring a false `No visual change` reason.

## Every delivered image must render where the recipient reads it

This covers any image you deliver (proof, mockup, report figure, chat attachment), not only proof. Delivery is part of the work. Show it in the client the recipient actually uses (a phone, GitHub Mobile, Teams, a browser signed out of your account), not only the one you wrote it in. A URL that opens for you proves nothing about them.

- Preserve the source's confidentiality and intended audience. Never move private bytes onto public or anonymous hosting to make an image render; if no destination keeps the audience right, say so and send nothing.
- Before upload, inspect the destination's access controls (who can open the link, whether it expires or is signed) and the image's pixels and metadata for private content. Prefer a bounded crop or synthetic data.
- Private repository `blob` or `raw` URLs, `raw.githubusercontent.com`, tokenised links and signed `private-user-images` URLs (minutes-long renderer URLs, not the stored reference) are a known risk: they depend on the viewer's sign-in, and clients may show a broken image. Do not present them as mobile-safe. `check-visual-proof.cjs` rejects them in pull request bodies; that is URL syntax only, not evidence that any other URL renders.
- Name the client you checked. If you could not check the recipient's client, say the rendering is unverified.
- A method (for example `gh` user-attachments) counts as supported only for the clients and repository access someone has tested; do not generalise from one.
