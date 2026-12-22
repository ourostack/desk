---
name: independent-review
description: Coordinate an independent reviewer of the current candidate, the disposition of its findings and re-review, leaving all fixes with the one Superpowers implementation owner.
---

# Independent review

Independent review is a required engineering input, not a second implementation method. The selected Superpowers implementation owner remains responsible for fixes and delivery. The reviewer observes and reports; it does not mutate the implementation tree.

## Prepare the review input

The reviewer uses the current candidate on its channel, the task branch as it stands when the review runs; there is no frozen candidate. Record the head it reviewed, uncommitted diff/content fingerprints and dependency/configuration fingerprints as evidence only, together with the requested outcome, approval and terminal boundaries, prior findings, test selection and available validation evidence. Give the reviewer enough primary source to evaluate the change, with precise exclusions and known unknowns. Distinguish the current reviewed source from historical runs. A reviewer that may experiment in a scratch copy gets the scratch rule for child briefs from `desk:work-orchestration` in its brief.

## Arrange independent review

If you're a child implementing the change, return the review brief and evidence to your authorized parent to arrange review. If you're the child reviewer, review the change yourself and report your findings. Do not delegate the review again.

If policy requires a person or a specific reviewer for this review, use only that reviewer. Human approval before merge is a separate step: complete the authorized review now and leave that approval pending.

As the main agent, check the task's delegation rules and the host's subagent tool. When both allow read-only review and no specific reviewer is required, use `superpowers:requesting-code-review` to dispatch a fresh subagent that didn't write the change. This reviewer is admitted without RoboRev. Wait for its report on the current candidate.

For RoboRev, use only the supported launcher in the host overlay's published skill. Verify the actual backend and effective instructions/plugins, not merely a command name or absent `--agent` flag.

If no authorized reviewer can run, keep review open and name the missing permission or capability and the next step. Reviewer availability does not authorize extra delegation. Do not self-certify or invent a fallback reviewer or weaker standard. A failed, timed-out, cancelled, partial, stale or unavailable review is not an approval.

## Disposition and re-review

Give each finding a stable identity and a source reference. The implementation owner records whether it is accepted, fixed, rejected with evidence, explicitly deferred under the approved scope, or blocked. A reviewer suggestion is evidence to examine, not permission to broaden the task or change its endpoint.

One implementation owner handles all remediation and re-review findings. Fix accepted in-scope findings through the selected Superpowers method, preserving test-first discipline and the required changed-production coverage. Never run a parallel RoboRev fixer alongside a separate implementation loop.

Acceptance requires a terminal exact-commit disposition with `source=post_commit` from that same implementation owner; a promised, in-flight, stale-SHA or duplicate result never substitutes for it. Never run `roborev fix` or `roborev refine` as a parallel remediation path, and never open a second fix loop beside the same owner's own loop. `desk:work-orchestration` gates a ready node's acceptance on exactly this disposition before it releases the node's reserved resources and recomputes descendants.

Request re-review with fresh source/diff fingerprints and the disposition record after changes. Retain prior reports and failed runs; a newer source fingerprint does not rewrite their outcome. Close the review gate only when the required independent review accepts the actual current input and all required findings have valid dispositions. Review approval does not authorize publication, main promotion, profile changes or cleanup beyond the recorded mandate.

## Reviewing the factory

When the change is to the factory itself, invoke `factory-work` first and put its review questions in the brief, including whether the change breaks a Lean principle or the terrarium.

## Evidence boundary

Keep reviewer output in the task's folder on `main`. Only secrets, credentials, raw private transcripts and customer data stay outside Git, cited by pointer; the doing record holds progress/rulings and summaries or references, not a copy of them. A reference and a declared hash alone do not prove an artifact exists or was verified. Preserve provenance labels and coverage limits.
