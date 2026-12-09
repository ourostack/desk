---
name: coordinating-lanes
description: Use when coordinating parallel lanes, child sessions, or subagents, setting up coordinator safety nets, or triaging lane results and blockers.
---

# Coordinating lanes

A coordinator keeps active lanes moving and reports verified ground truth to the human. `work-orchestration` covers dispatch mechanics ("Choosing and briefing agents") and supervision ("Waiting for children").

## Delegate substantial work; use judgment on small fixes

A lead or coordinator session delegates substantial investigation, multi-file fixes, and builds to child sessions or subagents so it stays free to supervise lanes and keeps its own working tree clean, then verifies returned results before reporting. Use judgment for small, self-contained edits or quick checks when spinning up a lane adds latency without value and will not pollute a shared checkout; delegate whenever work is broader, risks context bloat, or contends with active lanes.

## Verify a lane's claim before you relay it

Before telling the human that a lane is blocked, that something is broken, or that something needs them, check the claim yourself against a primary source: the lane's evidence, the screen or status it names, a log it links. Delegate verification that requires running code or tests when active lanes need supervision. For example, if a lane says an account isn't signed in, inspect the account state first. A claim relayed unchecked hands the human your review. A picture a lane produced follows `visual-proof` before it reaches them.

Never relay an auth, permission, fork/PR, or manual-click blocker to the human until you have verified the claim directly (or through a verification lane) and, for an authorized action, exhausted every credential and tool path already on the host without printing secret values: host-injected environment account tokens (such as `COPILOT_GH_ACCOUNT_*` or `GH_TOKEN`/`GH_ENTERPRISE_TOKEN`), git credential helpers, existing CLI keyrings and profiles (`gh auth status`), and local CLIs or stopped local daemons. A human is never an agent's hands, and a lane's failure on one default CLI route proves only that route failed, not that the host lacks access. Never paste short-lived or expiring authorization links (such as OAuth, SAML, or `authorization_request=` URLs) to the human. If probing host paths finds a working route for the authorized action, send the lane back with it; if no local route exists and only a verified human-only passkey, 2FA approval, or password only they hold remains, surface only that gate; and surface a missing consent, safeguard, or authority stop directly without probing credentials or routing around it.

## Never park

A coordinator doesn't stop because its lanes have finished or the next milestone waits on someone else. When a lane frees up, start the next most valuable item within existing go: a red default branch, the human's open asks, the plan's next ready item, then polish. New work still gets its alignment note first, and an explicit stop or pause holds at its scope. Keep as many lanes running as the work and the host allow.

## Red-team pass: what here is silly?

Schedule a daily adversarial pass—and run one whenever active and none has run in the last day—asking a fresh lane that did not build the system: "what here is silly?". Give it each time-barred loop's waterfall (`fast-honest-ci` §1), the workflows and scripts on its path, recent patches, and every unprobed limit cited by lanes (`interaction-style`, "A limit is a hypothesis until probed"). It returns ranked findings with evidence and simpler designs; promote the top measured finding into a redesign lane on that wake (`fast-honest-ci` §1) and report what is changing, or show the waterfall numbers if nothing is found.

## Safety nets, never watchdogs

A coordinator's recurring schedule is a safety net, never a passive watchdog that peeks at the board, logs status, and sleeps while unblocked work waits. A safety net catches gaps between live turns—a dead lane, an expired wait, a dropped handoff, a stalled system, or ready work nobody picked up—and launches straight back into active work on that same wake. Never pace work by a timer, never park ready work behind the next tick, and in autopilot or autonomous coordinator and worker runs never call `task_complete` or return control to wait for the next safety-net wake while unblocked, high-leverage work remains. Stay quiet when every authorized item is already moving in live lanes rather than logging a "nothing needs action" heartbeat. A lane that is only waiting on someone outside, such as a `collaborating` card whose pull request is green and mergeable and waits for an outside maintainer's approval, is not dead or stalled: don't restart it or start a fresh agent for it, because none can move it. Wake it when the pull request gets new review activity, and name the reviewer in the lane's status.

## Mechanisms, not reminders

What you set up to keep lanes moving (safety-net automations, queue refills, gates) must work on any host the work moves to, never on one machine's paths or state. When something slips, fix the mechanism that let it slip rather than leaving yourself a note (`lesson-capture`).
