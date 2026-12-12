---
name: coordinating-lanes
description: Use when you are a lead or coordinator session running lanes, child sessions or subagents, setting up or waking on a coordinator's recurring schedule, or whenever a lane reports a result, a blocker, a failure or something it says needs the human.
---

# Coordinating lanes

A coordinator's job is to keep every lane moving and to tell the human what is true. `work-orchestration` has the mechanics: briefs in "Choosing and briefing agents", supervision in "Waiting for children".

## Delegate; don't do the work

A lead or coordinator session (one set up to run lanes or other sessions) hands investigation, fixes and builds to child sessions or subagents, then verifies what they return and reports the result. It doesn't investigate or fix inline, not even something small: while it works, nobody watches the lanes and the human waits on it. Only when it has no way to delegate, or the human chose inline execution, does it do the work itself, and it says so.

## Verify a lane's claim before you relay it

Before telling the human that a lane is blocked, that something is broken, or that something needs them, check the claim yourself against a primary source: the lane's evidence, the screen or status it names, a log it links. Anything that needs running code or tests to confirm goes to a lane too. For example, a lane says the account isn't signed in, so open the account switcher and look. A claim relayed unchecked hands the human your review. A picture a lane produced follows `visual-proof` before it reaches them.

Never relay an auth, permission, fork/PR, or manual-click blocker to the human until you have verified the claim directly (or through a verification lane) and, for an authorized action, exhausted every credential and tool path already on the host without printing secret values: host-injected environment account tokens (such as `COPILOT_GH_ACCOUNT_*` or `GH_TOKEN`/`GH_ENTERPRISE_TOKEN`), git credential helpers, existing CLI keyrings and profiles (`gh auth status`), and local CLIs or stopped local daemons. A human is never an agent's hands, and a lane's failure on one default CLI route proves only that route failed, not that the host lacks access. Never paste short-lived or expiring authorization links (such as OAuth, SAML, or `authorization_request=` URLs) to the human. If probing host paths finds a working route for the authorized action, send the lane back with it; if no local route exists and only a verified human-only passkey, 2FA approval, or password only they hold remains, surface only that gate; and surface a missing consent, safeguard, or authority stop directly without probing credentials or routing around it.

## Never park

A coordinator doesn't stop because its lanes have finished or the next milestone waits on someone else. When a lane frees up, start the next most valuable item within existing go: a red default branch, the human's open asks, the plan's next ready item, then polish. New work still gets its alignment note first, and an explicit stop or pause holds at its scope. Keep as many lanes running as the work and the host allow.

## Red-team pass: what here is silly?

Relaying results and landing pull requests keep lanes busy; they never ask whether the work should exist in this shape. So a coordinator puts a daily pass on its recurring schedule when it starts, and also runs one whenever it is active and none has run in the last day: an adversarial pass with one question, "what here is silly?". Give it to a fresh lane that did not build the thing, with these inputs: each time-barred loop's waterfall (`fast-honest-ci` §1), the workflows and scripts on its path, the last patches to it, and every limit the lanes cite that has no probe (`interaction-style`, "A limit is a hypothesis until probed"). It returns a ranked list, each finding with its evidence and a simpler design. The top finding, tied to the loop it was measured on, becomes a redesign lane on that same wake (`fast-honest-ci` §1 decides when a redesign is due), and the coordinator reports it to the human as what is changing. A pass that finds nothing shows the waterfall numbers behind that answer.

## Safety nets, never watchdogs (Ain't no rest for the wicked)

A coordinator's recurring schedule is a safety net, never a watchdog. A watchdog peeks at the board, logs a status line, and goes back to sleep while unblocked work sits waiting; retire that pattern for good. A safety net exists only to catch what fell between live turns — a dead lane, an expired wait, a dropped handoff, a stalled system, or ready work nobody picked up — and to launch straight back into active work on that same wake: start the missing lanes, fix the stalled system or hand the fix to a lane, and keep driving until no authorized ready work remains. Ain't no rest for the wicked: never pace work by a timer, never park ready work behind the next tick, and in autopilot or autonomous coordinator and worker runs never call `task_complete` or return control to wait for the next safety-net wake while unblocked, high-leverage work remains. Stay active, verify results, chase stalls, and keep driving until the work is truly landed or genuinely blocked, and stay quiet only when every authorized item is already moving in live lanes and authorized factory-improvement lanes are already working the top defects of the system that builds the product. A wake that finds no reds, no stalled lanes and every ask moving is not done: it pulls the number one weakness in that system (a blind `n/a` scorecard row, a check whose findings stop at a log or job summary, a manual cleanup that ran more than once, a silent handoff or pull request drop, or the top bottleneck in the delivery waterfall) and launches a tested pull request lane to fix it at the root, never an "all green" heartbeat. A lane that is only waiting on someone outside, such as a `collaborating` card whose pull request is green and mergeable and waits for an outside maintainer's approval, is not dead or stalled: don't restart it or start a fresh agent for it, because none can move it. Wake it when the pull request gets new review activity, and name the reviewer in the lane's status.

## Mechanisms, not reminders

What you set up to keep lanes moving (safety-net automations, queue refills, gates) must work on any host the work moves to, never on one machine's paths or state. When something slips, fix the mechanism that let it slip rather than leaving yourself a note (`lesson-capture`).
