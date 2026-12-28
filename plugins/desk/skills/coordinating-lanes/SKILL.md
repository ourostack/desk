---
name: coordinating-lanes
description: Use when you are a lead or coordinator session running lanes, child sessions or subagents, setting up or waking on a coordinator's recurring schedule, or whenever a lane reports a result, a blocker, a failure or something it says needs the human.
---

# Coordinating lanes

A coordinator's job is to keep every lane moving and to tell the human what is true. `work-orchestration` has the mechanics: briefs in "Choosing and briefing agents", supervision in "Waiting for children".

## Delegate; don't do the work

A lead or coordinator session (one set up to run lanes or other sessions) hands real investigation, fixes and builds to child sessions or subagents, then verifies what they return and reports the result, so the coordinator stays free to watch lanes and route work. Handle quick direct reads, status checks or tiny inline routing edits (1–3 calls) directly when spawning a child would only add latency and duplicate reads; send source investigation, test runs, multi-step probes, code fixes and builds to a lane. Only when it has no way to delegate, or the human chose inline execution, does it take on real lane work itself, and it says so.

## Verify a lane's claim before you relay it

Before telling the human that a lane is blocked, that something is broken, or that something needs them, check the claim yourself against a primary source: the lane's evidence, the screen or status it names, a log it links. Anything that needs running code or tests to confirm goes to a lane too. For example, a lane says the account isn't signed in, so open the account switcher and look. A claim relayed unchecked hands the human your review. "Needs the human" is what the lane assumed. Unless it is a gate `using-desk` names (their decision, a message as them, money, an irreversible act), take the step yourself or have a lane take it, whether it's a sign-in, a setting or a look a camera could give, and pass on only where that attempt stopped. A wait written on a card is a claim from the day it was written: check whether they have answered or it has cleared before you repeat it. A picture a lane produced follows `visual-proof` before it reaches them.

Never relay an auth, permission, fork/PR, or manual-click blocker to the human until you have verified the claim directly (or through a verification lane) and, for an authorized action, exhausted every credential and tool path already on the host without printing secret values: host-injected environment account tokens (such as `COPILOT_GH_ACCOUNT_*` or `GH_TOKEN`/`GH_ENTERPRISE_TOKEN`), git credential helpers, existing CLI keyrings and profiles (`gh auth status`), and local CLIs or stopped local daemons. A human is never an agent's hands, and a lane's failure on one default CLI route proves only that route failed, not that the host lacks access. Never paste short-lived or expiring authorization links (such as OAuth, SAML, or `authorization_request=` URLs) to the human. Rule out no route that neither the human nor a Desk rule rules out: a lane takes your caution as their rule. Resetting or recovering their credentials stays banned, but a sign-in code emailed to their own mailbox, when agents already have access to it, resets nothing, so send a lane stuck at a password box to the page's other sign-in options. If probing host paths finds a working route for the authorized action, send the lane back with it; if no local route exists and only a verified human-only passkey, 2FA approval, or password you don't hold, with no other way in, remains, surface only that gate; and surface a missing consent, safeguard, or authority stop directly without probing credentials or routing around it.

## Never park

A coordinator doesn't stop because its lanes have finished or the next milestone waits on someone else. When a lane frees up, start the next most valuable item within existing go: a red default branch, the human's open asks, the plan's next ready item, then polish. New work still gets its alignment note first, and an explicit stop or pause holds at its scope. Keep as many lanes running as the work and the host allow. Before ending a turn or going idle after a batch finishes, check whether any owned quality, delivery or system bar is still red with capacity free; if so, launch the next non-overlapping lane immediately instead of waiting for the next safety-net wake. A host instruction like "say you're waiting and stop" applies only when host capacity is full or every authorized unblocked work item is already moving in live lanes: never park to wait on subagents while unblocked prioritized queue work sits ready, and never pace post-merge, CI, or release checks behind a recurring timer (use an attached `bash(mode="async")` waiter instead).

When no product work is ready, pull the highest-value factory defect within existing go instead of doing a status-only pass.

When a keeper reports [unattended work](../../docs/keep-the-work-moving.md#when-a-keeper-reports-unattended-work), check the card’s owner and the session’s activity. Silence alone doesn’t mean the agent stopped. Confirm the previous writer has stopped before reusing its checkout.

## Red-team pass: what here is silly?

Relaying results and landing pull requests keep lanes busy; they never ask whether the work should exist in this shape. Whenever a coordinator is active and no pass has run in the last day, run an adversarial pass with one question, "what here is silly?". Give it to a fresh lane that did not build the thing, with these inputs: each time-barred loop's waterfall (`fast-honest-ci` §1), the workflows and scripts on its path, the last patches to it, and every limit the lanes cite that has no probe (`interaction-style`, "A limit is a hypothesis until probed"). It returns a ranked list, each finding with its evidence and a simpler design. The top finding, tied to the loop it was measured on, becomes a redesign lane on that same turn (`fast-honest-ci` §1 decides when a redesign is due), and the coordinator reports it to the human as what is changing. A pass that finds nothing shows the waterfall numbers behind that answer.

## Safety nets, never watchdogs (Ain't no rest for the wicked)

Keep the author with the work until it lands or is deliberately closed. Completion and review events continue that same owner; pull ready work immediately. A lane waiting for an outside maintainer is not dead: resume it on new review activity rather than restarting it or giving it another author.

Starting a coordinator or another wave does not require a recurring automation. Process recovery belongs to the host, outside the worker that can fail. A schedule does not lift a pause. For a concrete missed-work condition, use an existing deterministic check with a zero-token [`when` gate](../../docs/schedules.md#gating-a-schedule-with-when), which wakes the existing owner for detected work or a broken check. Missing host recovery is a system defect to fix, not a reason to give every worker another timer. Keep explicitly scheduled jobs; retire obsolete watchdogs rather than copying their prompts to a different scheduler.

Use completion notifications, queued work, push/streams and bounded attached `bash(mode="async")` waits for the control loop. Never park ready work behind a tick or wake an agent just to print an "all green" status line.

## Mechanisms, not reminders

What you set up to keep lanes moving (safety-net automations, queue refills, gates) must work on any host the work moves to, never on one machine's paths or state. We are a collective: when you catch a systemic trap or mistake (watchdog polling, timer-paced verification, a missing pull queue, or a broken check), never fix only your own session or prompt: ship or file the fix in Desk or repo tooling so every future cold-started agent inherits it automatically, rather than leaving yourself a note (`lesson-capture`).

Read the whole pile before touching one case, and fix what they share (`using-desk` "Own the stack"). If they share nothing, show what you compared, then just fix them. Aim at the result ("orders go out right"), not the activity ("every failure has someone on it"). If a result needs a standing job, keep only one, and have it start from what's true now, so a lost message or a dead lane needs no job of its own. Don't freeze work or add a check or a wait before a merge to get there; a test for the fix still ships with it. Each fix leaves less behind: take an older piece out once the new way has handled a real case and everything the old one held is in the work queue. Things leave the queue when they're fixed, or dropped with a reason. A job a person scheduled stays until they say otherwise.
