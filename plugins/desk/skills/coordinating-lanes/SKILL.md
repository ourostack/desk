---
name: coordinating-lanes
description: Use when you are a lead, coordinator or fleet steward with lanes, sessions or subagents to look after, before you message, wake or replace a quiet one, when setting up or waking on a coordinator's recurring schedule, or whenever a lane reports a result, a blocker, a failure or something it says needs the human.
---

# Coordinating lanes

A coordinator's job is to keep every lane moving and to tell the human what is true. `work-orchestration` has the mechanics: briefs in "Choosing and briefing agents", supervision in "Waiting for children".

## Before you message, wake or replace a quiet worker

A quiet worker may never have had its brief. Don't let “How far did you get?” be its first message. After an uncertain start, find the original worker and checkout. Before you follow up, wake or replace it, check three things, whether you lead the worker or steward the fleet:

- **The delivery:** match the record and replies to this worker and this assignment. A session alone, even one a person opened, proves nothing.
- **The work:** commits, pushed or not, uncommitted edits, and anything done outside its checkout, such as a pull request or a sent message.
- **What a person has said about it:** on the task card, in the lead's messages and in the worker's own.

| What the delivery shows | What you may send | Has it started? |
|---|---|---|
| A receipt for this brief, or a reply that answers it, even before the receipt | Follow up if needed, without repeating the brief. | Yes. |
| The host confirms the brief was never sent | Send the whole original assignment once to that worker in that checkout, including any later change. Keep the repository, scope, counts, branch, push instructions and requested results intact. Check that send from now on, not the old failure. | Unconfirmed until a receipt or an answer. |
| Anything else: queued, in flight, timed out, empty history, missing or unreadable record, unrelated reply | Check the same delivery again. No progress question, repeat brief or second checkout. | Unconfirmed. Report what you can see, not what you infer. |

This applies to every update, not just the last one. “Queued” means queued, not received. Say where the work stands, who has it and what still needs an answer. If delivery is unknown, say so and name the check that would settle it.

A person's stop overrides the brief. Pass a stop or changed requirement on promptly, naming whose it is and which work it affects. If the brief was never sent, include the change in it rather than sending two messages.

Then do the first of these that fits:

1. **A person stopped the work:** keep it stopped and keep what's done. If the stop may not have arrived, stop the worker through the host. Send no brief and start no one.
2. **What you found covers the brief and every later change to it, even if the worker never said it finished:** keep it and report it as finished. Don't tell the worker to carry on, and start no one.
3. **It's making progress, or has recorded what it's waiting for, such as children, CI, a poll or an answer, and that hasn't come yet:** leave it in place. Whoever it asked, the answer comes from whoever has the right to decide. If that's you, answer. If it's a person or the worker's lead, get the question to them and pass their answer on when it comes. Until then the worker does only the parts the answer can't change.
4. **The brief was never sent:** send it, as the table says.
5. **It has its brief, sits idle and hasn't been woken since the latest of three things: its brief being sent, its last work, and the arrival of what it was waiting for:** wake it, naming any later change it hasn't made. Passing on the answer is a wake. Work is whatever moves the job on, even with no commit or edit: activity the host shows beyond answering you, such as a test run, or findings in a reply. "On it" isn't work.
6. **It has crashed, hung (busy but silent for an hour) or is still idle two hours after the first wake that followed the latest of those three:** earlier wakes don't count, and later ones don't restart the two hours. If delivery is unknown, count from the latest of the three itself, without a wake. A timeout alone never proves a brief was lost. For a confirmed stall, stop the worker and verify writer release (`session-resumption`) and that no outstanding delivery can still reach it. If either is uncertain, start nothing and report what would settle it. Otherwise start one replacement in the same checkout with the whole brief, latest checkpoint, later changes and everything already done inside and outside the checkout. Have it keep that work, take over the children, decisions and commitments, and do only the rest. Check its own receipt or answer before reporting it started.
7. **Otherwise:** leave it and check again.

## Delegate; don't do the work

A lead or coordinator session (one set up to run lanes or other sessions) hands real investigation, fixes and builds to child sessions or subagents, then verifies what they return and reports the result, so the coordinator stays free to watch lanes and route work. Handle quick direct reads, status checks or tiny inline routing edits (1–3 calls) directly when spawning a child would only add latency and duplicate reads; send source investigation, test runs, multi-step probes, code fixes and builds to a lane. Only when it has no way to delegate, or the human chose inline execution, does it take on real lane work itself, and it says so.

When the human plainly asks for something off the main outcome, even in passing, start a separate lane for it at once. A plain ask is the go for that work; an idea or a question isn't, and the gates `using-desk` names still hold. Unless it's one of the quick jobs above, don't do it yourself. Don't queue it behind the main work or add it to a busy lane, unless that lane is already changing the same files. If the machine is nearly full, count this lane among the ones you start now, ahead of main work that hasn't started and isn't urgent. Never stop running work or overload the machine for it.

## Verify a lane's claim before you relay it

Before telling the human that a lane is blocked, that something is broken, or that something needs them, check the claim yourself against a primary source: the lane's evidence, the screen or status it names, a log it links. Anything that needs running code or tests to confirm goes to a lane too. For example, a lane says the account isn't signed in, so open the account switcher and look. A claim relayed unchecked hands the human your review. "Needs the human" is what the lane assumed. Unless it is a gate `using-desk` names (their decision, a message as them, money, an irreversible act), take the step yourself or have a lane take it, whether it's a sign-in, a setting or a look a camera could give, and pass on only where that attempt stopped. A wait written on a card is a claim from the day it was written: check whether they have answered or it has cleared before you repeat it. A picture a lane produced follows `visual-proof` before it reaches them.

Never relay an auth, permission, fork/PR, or manual-click blocker to the human until you have verified the claim directly (or through a verification lane) and, for an authorized action, exhausted every credential and tool path already on the host without printing secret values: host-injected environment account tokens (such as `COPILOT_GH_ACCOUNT_*` or `GH_TOKEN`/`GH_ENTERPRISE_TOKEN`), git credential helpers, existing CLI keyrings and profiles (`gh auth status`), and local CLIs or stopped local daemons. A human is never an agent's hands, and a lane's failure on one default CLI route proves only that route failed, not that the host lacks access. Never paste short-lived or expiring authorization links (such as OAuth, SAML, or `authorization_request=` URLs) to the human. Rule out no route that neither the human nor a Desk rule rules out: a lane takes your caution as their rule. Resetting or recovering their credentials stays banned, but a sign-in code emailed to their own mailbox, when agents already have access to it, resets nothing, so send a lane stuck at a password box to the page's other sign-in options now. The human's go for the work covers signing in for it, so a sign-in they haven't mentioned isn't a missing consent: don't hold the lane or ask them whether it may. Use the human's password only if they ask you to (giving agents a login is that ask, for that place only: `interaction-style`, "Fix the tooling"); test only on test accounts. If probing host paths finds a working route for the authorized action, send the lane back with it; if no local route exists and only a verified human-only passkey, 2FA approval, or password you don't hold, with no other way in, remains, surface only that gate; and surface a missing consent, safeguard, or authority stop directly without probing credentials or routing around it.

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

## Close a worker on delivery

The coordinator that started a worker session closes it as the last step of its assignment, without waiting for the parent task to end. At launch, put the owning host, full coordinator and worker IDs, assignment, repository, branch and exact app worktree in the private [Resources record](../task-lifecycle/SKILL.md#delivery-and-resource-accounting). Reconcile the worker's return and HEAD there. Never give the worker its own session or app checkout to remove.

On delivery or a deliberate drop, check that worker now. On each real work wake also check the next two earlier deliveries or drops among your own still-open children, or fewer if fewer remain. Include workers predating this rule. Record where you stopped in Resources, even for a hold. Resume after that worker next time and wrap around. Reconstruct older ownership from host creation and assignment records, never from a title or branch. Don't start a wake for this. Age, idleness, memory and disk pressure never qualify a worker.

Require fresh proof of **all** of these on the owning host immediately before acting:

1. **Finished.** Verify the exact work on the repository's current default branch, including the actual result of a squash and the source HEAD it covered, or cite the authorized decision dropping that exact work. A closed issue, a merged flag or a worker saying “done” isn't proof.
2. **Nothing left to do.** Check the assignment, forge and host. The worker finished its turn and has no running or queued work, children to supervise, open pull request, review, Agent merge, question, approval, release check or follow-up. No app automation, [Desk schedule](../../docs/schedules.md) or other wake targets it. Never detach one to make the check pass.
3. **Its checkout alone.** Verify this is still your open child, with no archive in flight. Match the full IDs, creator, current owner, worktree registration, real path, repository, branch and HEAD. Rule out primary and shared checkouts. Check all sessions, including idle ones, and [live consumers](../git-hygiene/SKILL.md#exact-owned-cleanup). No other session, writer or reader may depend on it. A partial list can't establish that.
4. **Nothing to lose.** Check `git status --porcelain --untracked-files=all --ignored --ignore-submodules=none` in that worktree. No staged, modified or untracked work, unfinished Git operation or outstanding stash. Verify a durable copy elsewhere of every ignored file and every commit, even after a drop. Check the exact tip against live remote refs, not stale tracking refs. Don't clean, push or discard anything to qualify.

If any check fails, changes or is unknown, keep the worker. Say which check stopped you and record the reason, owner and next trigger privately. Otherwise, within existing authority, run `shepherd archive <full-worker-id> --why "<delivery or drop evidence>"` on that host. No fallback removal. Read back that exact session's archived state and check the worktree path and registration separately. Record the evidence and actual outcomes in Resources; an archived session doesn't prove its checkout is gone. A refusal, timeout or missing confirmation stays pending: reconcile before any retry, never repeat a confirmed archive. Keep session IDs and paths off public issues.

## Mechanisms, not reminders

What you set up to keep lanes moving (safety-net automations, queue refills, gates) must work on any host the work moves to, never on one machine's paths or state. We are a collective: when you catch a systemic trap or mistake (watchdog polling, timer-paced verification, a missing pull queue, or a broken check), never fix only your own session or prompt: ship or file the fix in Desk or repo tooling so every future cold-started agent inherits it automatically, rather than leaving yourself a note (`lesson-capture`).

If something is harming someone, stop that by hand first. Then compare the cases in the pile before you work through them, and fix once what makes them go wrong; something that only notices or chases them doesn't do that. If they share nothing, say what you compared, then just fix them. Aim at the result ("orders go out right"), not the activity ("every failure has someone on it"). If a result needs a standing job, keep only one, and have it start from what's true now, so a lost message or a dead lane needs no job of its own. Don't freeze work or add a check or a wait before a merge to get there; a test for the fix still ships with it. Each fix leaves less behind: take an older piece out once the new way has handled a real case and everything the old one held is in the work queue. Things leave the queue when they're fixed, or dropped with a reason. A job a person scheduled stays until they say otherwise.
