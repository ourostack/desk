---
name: pr-surface-hygiene
description: Use before drafting, opening, or editing a PR description, marking a PR ready or requesting review, publishing top-level PR comments, or writing an issue, commit message or test in a public repository about something that happened to a real person or on a real machine or network.
---

# PR surface hygiene

People who did not watch a PR get written read its description and comments, often long after. Content that rots faster than anyone refreshes it misleads them, and content a pipeline already enforces is noise. Findings from `pr-self-review` and other evaluators cite these rules as `PSH-NNN`.

In scope: the PR description, top-level PR comments and replies not inside a reviewer thread. PSH-014 covers everything a public repository holds. PSH-015 also covers posting and editing GitHub issue comments and PR review-thread replies. "PR ready" chat posts follow their own section below. Otherwise out of scope: replies inside a reviewer's thread (the thread anchors the location), commit messages (the spirit still applies), doing logs and task cards.

## PSH-001 — pipeline-enforced signals belong to the pipeline

If a required pipeline or branch policy enforces it, leave it out of the description: test pass counts (`[x] 312/312 green`), integration results, diff-coverage percentages, formatter and lint gates. `## Test plan` holds only human validation: manual runbooks ("INT smoke: hit X then Y, verify Z"), spot checks against dashboards, queries or logs, items a reviewer should verify, and things no gate checks (backward compatibility, rollout, runbooks, dark-launch switches). Open the section with:

> _Pipeline-enforced coverage (unit + integration + diff-coverage + style) is signaled by required-pipeline green. Items below are human-validation only._

## PSH-002 — stable anchors, not brittle inlines

| Brittle | Stable |
|---|---|
| `(12 tests)` after a unit summary | The test class or a `--filter` string, or nothing |
| `GraphServiceAdapter.cs:2745` | `GraphServiceAdapter.UpdateChannelAsync` |
| "the third unit" or other doing-doc numbering | The unit's name or the behavior it landed |
| "p99 ~42 ms on my dev box" | A link to the production dashboard |
| `312/312 green` | Pipeline green (PSH-001) |
| An undated timing from development | Dated, scoped evidence, or nothing |

Method and class names, thread IDs, test filters and behavior descriptions survive reformatting, refactors and archiving.

## PSH-003 — verify tracker citations; cited items must stand alone

Before citing a work-item ID in a description, comment or commit, read the item and confirm its title fits the role you cite it for, its state is what you expect and its body is not empty. Two follow-ups with similar wording are easy to swap; keep a one-line ID-to-title cheat sheet in the iteration notes. The cited item must explain itself: the scenario, what is still unknown, the evidence or telemetry shape, the decision rule for each outcome and where it came from. Fill an empty body before linking it.

## PSH-004 — say which kind of "agents" you mean

"Agents" can mean the reader or the reviewer's helper. Write `For agent reviewers: ...` when the agent is the reader, and `**Tip:** have your agent ...`, `Have your agent ...` or `Agent-assisted review: ...` when it helps a human. Never a bare `Agents: ...`.

## PSH-005 — write for the fresh reader

Lead with orientation, then substance, then the action. Cut:

1. **Self-referential glue** about how this artifact relates to another ("This comment is the per-step trace of what the description claims"). Start with the substance ("Per-step trace of the X chain").
2. **Decorative counts, SHAs and timelines** that do not help the reader navigate ("19 fail-fast steps" before a table that counts them; "against current HEAD (b390b8a418)"). Prefer method names even where a line range would help.
3. **"Updated for HEAD X" footers.**
4. **Pre-emptive defense** of a choice the reader has not questioned ("One PR by design — splitting would lose composition"). Chat posts are the exception (below).

If a fresh reader would ask "what does the author mean by X?", rewrite or drop it. Give each precise value (count, SHA, range, date) one home; anything else links to it.

## PSH-006 — no fabrication

Calendar timelines, historical specifics, code-mechanism claims and bot-derived urgency follow [`operator-voice-comments`, "No fabrication"](../operator-voice-comments/SKILL.md#no-fabrication).

## PSH-007 — "out of scope" means this repo

List only items that are in the same repo, could have been part of this diff and were deliberately deferred with a tracked reason. Ask: "if this were done, would it land in this PR's repo?" If not, it does not belong in the list. Cross-repo context goes in the "What" section as one line of track framing ("Part of [Feature N]; this is the <repo> piece. The AdminUX side ships separately as <Task M>."), without prose about why the work was split.

## PSH-008 — use the repo's template and convention

Before opening any PR, look for a template (`.github/PULL_REQUEST_TEMPLATE.md`, `.github/PULL_REQUEST_TEMPLATE/*.md`, a root or `docs/` `pull_request_template.md`, or the host's equivalent) and read the last two or three merged PRs, which show the real convention; if the operator has written PRs in the repo, mirror theirs. Never invent sections (`## Problem`, `## Background`, `## Validation`) where a template or convention exists. Without either, a short `## What` and `## Why` is the safe default. Fill every section the template has, with no placeholders; if you can't tell what a section wants, read how recent merged PRs filled it. A demo or screenshot section gets before and after captures from a working build whenever the change is something a person sees ([`visual-proof`](../visual-proof/SKILL.md)). Only for the draft exception in PSH-010, point that section to the opening note until you can add the captures.

## PSH-009 — one body for human and agent readers

Anything both people and agents read (PR descriptions, bug reports, runbooks, status posts) gets one canonical body. No "For your AI agent" or "Agent prompt" section and no JSON or YAML that mirrors the prose: a second copy drifts. Use stable headings ("Repro", "Acceptance criteria", "Suspect code surface"), put queries and commands in code blocks and references in tables, and use `<details>` for depth humans skip. A separate machine-readable attachment for tooling is fine.

## PSH-010 — visual proof blocks creation and readiness

Before opening a PR (including a draft), marking it ready or saying it is ready for review, read the full diff. If anything a person sees changes, including rendered documents, replies, errors or settings, put an inline image of the actual changed result in the body. A link, comment, terminal success line or general promise to add proof later does not count. Only wholly nonvisual work can use a standalone `No visual change: <specific accurate reason>` and `--visual-change no`. Privacy is not a no-visual-change reason.

Run the bundled checker against the exact body to publish, using the actual loaded skill directory and a body file of your own (PSH-015):

```sh
node <loaded-desk-plugin>/skills/pr-surface-hygiene/check-visual-proof.cjs --body <pr-body-file> --visual-change yes
```

**When the picture needs the draft.** You may open a draft without the image only if the repository allows it, the PR's own CI runs on drafts and it is the only approved way to produce the entire visible result. Check for an approved local or synthetic-data run first. Ordinary and mixed visible changes still need images before opening. For the exception, use `--visual-change pr-ci-only --draft` instead of `--visual-change yes`. Start the body with this exact line, replacing `the named test annotations` with the specific result to capture in two or more plain words:

```text
Visual proof pending: This PR's CI is the only approved way to show the named test annotations. Embed a capture from that run before review.
```

After authorized creation or a body update, read back the saved body and draft status, rerun the check and inspect the rendering. Use `--draft` only for draft creation or a confirmed draft readback. As soon as the result appears, replace the note with a real inline capture from this PR's own CI run. Check it against the run for the current head. If the check only runs after readiness or safe proof is unavailable, report the gap and stop.

**Before marking ready, requesting review or saying it is ready**, recheck the current diff and saved body without `--draft`, even if the PR is still a draft. Use `--visual-change yes` for all visible work. A pending note blocks review even alongside an image. A nonzero exit blocks the action. Correct gaps only within existing authority. This gate never grants permission to create, edit or change a PR's state.

The checker accepts HTTPS Markdown images, reference images and quoted HTML `<img src="...">` images; it rejects common comment/code examples, placeholders and URLs that need a repository sign-in to load (`github.com/.../blob/` or `/raw/`, `raw.githubusercontent.com`, tokenised or `jwt`-signed `githubusercontent.com`, including `private-user-images`, which are temporary renderer URLs rather than the stored attachment reference; canonical `github.com/user-attachments/assets/...` URLs pass the checker). It checks presence only. Verify the classification and approved routes yourself, inspect the rendered body, open the images with the intended reviewer access and check their source, relevance and privacy. Badges, unrelated images, hidden markup and stale captures do not count even if the checker passes. Replace unsupported markup with a plain inline image; do not skip the check.

For private captures, use [`visual-proof`, "Privacy-safe rendered proof"](../visual-proof/SKILL.md#privacy-safe-rendered-proof). If safe proof cannot be produced, keep readiness blocked and state what remains unverified.

## PSH-011 — offer repository enforcement; do not install it by default

When the repository lacks equivalent enforcement, recommend the [opt-in PR template and CI check](repository-setup.md). Offer setup once in the current task; a PR-writing request does not authorize changing repository workflows, templates, required checks, permissions or user-wide rules. Preserve existing templates and policy. Install only within explicit repository-owner approval, and leave required-check settings to their authorized owner.

## PSH-012 — the body says why the diff exists

The reviewer learns what changed from the diff. The body tells them what the diff can't: why it exists. Say that in a short paragraph: the problem or constraint, the approach in a sentence, and the one decision a reviewer would otherwise question. When the reason is obvious, one sentence is the whole body; go past a paragraph only for a reason you can name.

- **Describe the approach; never recap the diff.** "Moves retries into the client so callers stop retrying twice" is fine. A list of the files, functions or skills changed is not, at any length.
- **Never narrate how you got here.** No "tried X, then Y", "after review" or history of iterations. State each decision as its current reason ("uses Y because Z").
- **No process status.** CI results, force-push notes and self-review findings already fixed stay out (PSH-001).
- **Put nuance where the reviewer meets it.** Why one line reads as it does is a code comment; a point about one hunk is a review comment on that hunk. Only why the whole diff exists belongs in the body.
- **Link context inline,** on the words it explains, to the thing's own page rather than the PR that made it, instead of writing backstory or a trailing "Related" list.

Adapted from Tim Clem's [`pr-author`](https://github.com/tclem/dotfiles/blob/main/copilot/skills/pr-author/SKILL.md).

## PSH-013 — the Tim check before a PR reaches GitHub or a reviewer

Before you open a pull request, change its body, mark it ready or ask anyone to review it, ask yourself: would Tim Clem approve the shape of this PR? Tim is the engineer whose [Copilot instructions](https://github.com/tclem/dotfiles/tree/main/copilot) PSH-012 and the rules below adapt. Run the check yourself on the current diff and saved body and fix what fails before going on; it is your gate, so never wait for the operator to run it. It passes when:

1. The body passes PSH-012, fills the repository's template (PSH-008) and meets PSH-010 for the action you're taking. Its pending note covers only opening or updating a qualifying draft.
2. Every new or changed test catches a concrete regression and fails with the fix reverted ([`evidence-discipline`, "A test earns its place"](../evidence-discipline/SKILL.md#a-test-earns-its-place)).
3. A fix changes the one place the invariant broke, with no backstop stacked on it ([`runtime-symptom-investigation`, "Fix the one place it broke"](../runtime-symptom-investigation/SKILL.md#fix-the-one-place-it-broke)).
4. Every review thread has a reply backed by evidence, and only threads the evidence settles are resolved ([`pr-feedback-on-own-pr`, "Each review item is a hypothesis"](../pr-feedback-on-own-pr/SKILL.md#each-review-item-is-a-hypothesis)).
5. Required checks are green on a head that includes the current base branch.

Items 1 to 4 hold before the PR is opened or its body changes. Item 5 holds before it is marked ready, sent to a reviewer or merged by hand; auto-merge already waits for it. Where a merge queue, or a relay with `requireCurrentBase`, runs the checks with the newest base before it merges, leave the base to it: green checks on the PR's own newest commit and a clean merge meet item 5 for marking it ready and asking for review, and a base that moves afterwards doesn't undo that. Hold it because of the base only for a named change there that could break it. Any other reason to hold it still stands. Where required checks start only once a pull request is ready, mark it ready and ask for review as soon as items 1 to 4 hold for review, including the real capture for any visible change; item 5 then holds before it merges. If the merge also needs a result those checks don't enforce, such as a named test passing on its first attempt, ask the reviewer to approve only after reading it. The check adds no signature or AI credit line: credit stays with the person (`plain-language`).

## PSH-014 — a public repository never tells a real person's story or maps their machines

Bugs are often found through a real person: a relative who couldn't sign in, an owner who was travelling. Before you write anything a public repository will hold (a description, issue, comment, commit message, test, fixture or screenshot), check its visibility with `gh repo view --json visibility`, then tell the story with a made-up person: "someone who signed up with a hidden email", not who it was. Leave out who they are to the operator, where they are or when they travel, who is home, how they sign in, and their messages, numbers and health. Keep the real case on the private desk card and don't link it. A public credit a person already has, such as an artist's name in a README, can stay.

An incident or setup report maps someone's machines the same way. Say what was proven and what each machine is for: "a second Mac has its own root SSH, checked with the first one off". Leave out LAN and tailnet addresses, `root@` targets, key and certificate fingerprints, the names of vault and Keychain items, and how an employer manages the Mac. For an example address use `192.0.2.10`. The exact values go on the private card, where the next agent will look for them.

In an issue note about a stop, say who asked, what it covers and what ends it, as [`draining-issues`](../draining-issues/SKILL.md#when-you-withdraw-a-reason-for-stopping) sets out. Keep the requester's name if the issue already shows it and nobody has asked to withhold it. If the name can't be public, say that a person asked, that their name is withheld and who can confirm the stop. If the stop covers one machine, use its name if it can be public; otherwise use a label that readers can share and use to tell it from the others.

Get it right before the first push. Editing a description leaves the old text in its edit history, a removed commit still opens by its SHA, and a squash can carry commit messages to `main`. If something does get out, reword what is live (for a comment, post the reworded one, repoint links to it and delete the old one), then tell the operator what was visible, for how long and what remains. The `private-details` check in ourostack/.github catches only phone numbers and coordinates, so a pass says nothing about names, whereabouts or machines.

## Allowed specifics

- A reply inside a reviewer's thread may cite that thread's line or quote its code.
- Dated, scoped evidence ("INT, 2026-04-22 14:05, my-dev-tenant") is fine.
- A number that is part of the behavior ("retries up to 5 times", "cache TTL is 30 seconds") is fine.

## Check every line

Whether you are writing a surface or auditing one another owner drafted (for example `artifacts/pr-description.md` from the Superpowers owner, before authorized publication through `desk:using-superpowers-with-desk`), ask of each line: does a required pipeline already enforce this? Will it rot before the PR closes? Will it still be true in six months? Is there a stable anchor that says the same? Fix or drop any line that fails; edit the draft in place before the PR opens, when fixing is cheap. Upstream drafts typically list test suites in `## Test plan`, add `(N tests)` to units, cite `file:line` and say "Unit N". If the draft is clean, say nothing.

## Chat-share posts

A "PR ready for review" chat post is not a short PR description. The reader is deciding whether to open the PR at all, and the chat client already previews the title.

1. Do not restate the link preview.
2. Lead with the action: "X PR ready for review!"
3. Add one line that heads off the first reaction (size, scope, the ask, urgency) and says where the longer answer is ("see the description's 'how to review' section"). This overrides PSH-005's rule against pre-emptive defense.
4. Keep it to two to four short lines.

Leave greeting, mentions and formality to the operator; `operator-voice-comments` covers the chat register.

## PSH-015 — publish text only you can write

Every session on a machine shares `/tmp`. Two that both chose `/tmp/body.md` each changed the other's pull request. Write the body in the folder `mktemp -d` prints, and use that one file for the check and for `--body-file`. Save a description you download to edit there too. Short text needs no file: `gh ouro-pr`, `gh pr create`, `gh pr edit` and `gh issue comment` take it on standard input with `--body-file -`.

Finish creating the body before running the publish command. If writing the file or preparing the stdin text fails, don't publish. A pipe from a generator that can fail may still send part of the text.

When Desk needs evidence that you opened a PR, run the publishing command by itself with the exact private body-file path written out in single quotes. A pipeline, heredoc or shell variable does not count as creation evidence.

After you publish or edit, read the whole saved description or comment back from GitHub and compare it with the text you intended to send. For a pull request, compare the saved title too.
