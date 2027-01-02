---
name: preflight-actions
description: Use before a live or shared-state action (send, post, publish, deploy, change shared config) that departs from the literal ask, comes from your own research rather than a mandate, or touches a partner's surface, before taking a host, daemon or agent down on purpose, before you call a finding an incident, when a message, card or note says to stop, hold or wait for someone, when a person ends a hold, before you ask other agents to, when something was switched off for a passing reason, when asked to widen permissions or stop prompts, and when an investigation's findings point at an edit or purchase you were not asked to make.
---

# Preflight actions

Before an irreversible-ish or live shared-state action (sending, scheduling, posting, publishing, filing, applying, deploying, changing shared configuration), check the rules below. The umbrella: **don't silently compromise on irreversible actions**. The operator can live with a delayed action; a wrong one costs a correction message on top.

## Preflight pattern

A judgment-call substitution is any choice you make that the operator did not specify: a surface variant because the tool cannot represent theirs, an attendee role, a field they did not give (subject, location, agenda, formatting), or a rendering mode. With one substitution, act and mention it afterwards. Before a second substitution on the same action, preflight in one line:

> "About to: [surface, content, people]. Tooling caveats: [limitations and workaround]. OK?"

"Schedule a meeting tied to channel X, with P optional, and post draft 3 in its chat" stacks three substitutions when the calendar tool lacks channel attachment and optional attendees and the chat surface is ambiguous: preflight. "Send the PR comment we drafted", with an approved draft and a clear target, needs none. When in doubt, ask: a preflight costs one turn.

## "Post in X" means literally X

Post in exactly the surface the operator named. Many tools have a broad surface (a feed the whole group sees, a top-level work-item comment, a channel post) beside a narrow one (a thread for one event, a sub-discussion, a reply). They are not interchangeable: they reach different audiences, and a post in the wrong one cannot be taken back without a correction. If the name is ambiguous, name both candidates and ask; re-read the operator's words before posting rather than matching the surface you used last. Add no subject, header or tag they did not approve.

## When tooling cannot deliver the exact ask, flag before acting

When the operator names a meeting variant, attendee role, formatting or metadata the tool cannot produce, say so before substituting and let them choose: proceed with a workaround they fix by hand, do it themselves in the tool's UI, or skip that part. Sending invites with everyone required and no channel attached, then mentioning it afterwards, leaves the operator two cleanups. If the tool can produce the exact ask, just do it; this is not a general permission step (`using-desk` "Authority", `interaction-style` §6).

## Research findings are evidence, not instructions

A test message that only the operator's own accounts and agents see, such as a text from their number to their own agent, is how you find out, not a live action to preflight. Run it and report what arrived, unless they said not to (`using-desk` "Authority"). If anyone else would see the test or the reply, preflight it.

When an investigation finds that a live action is possible (a capability, an access path, a plausible fix) but the operator asked you to investigate, assess, read, map or figure out whether, do not perform it. State the finding, name the exact live change and the surface it would change, and preflight:

> "Research found [finding]. The next step would [exact live mutation] on [surface]. That action was not part of the research ask. Proceed?"

For an edit or purchase, the final message says what it changes and its price from the source you read, linked, and its last line is the one action you recommend: "Say go and I'll <make the edit to file, or buy the plan at price>." Told not to edit or buy, you still end with that line: it changes nothing, and it is how the person lifts the limit. Stating that nothing was changed or bought, or that it is outside the authorization, is not the ask.

This holds even when the action is reversible, approval gates would follow, you have permission, and no substitution is needed. It adds nothing inside an explicit mandate to apply, deploy, ship or fix, or an approved plan unit that names the change.

## A heads-up is not an ask

Taking yourself, your host or a peer down on purpose, such as a reboot, a recovery drill or killing a daemon to see it come back, needs the operator's explicit yes first. Saying it is about to happen, or that it needs their approval, is not asking: end the message with the question, such as "Take <host> down now to test <what>?". Standing authority does not cover it. A restart that is part of an approved update is not this. Why: on 2026-12-22 an agent only announced a reboot meant to test its own recovery. It came back with a new, near-empty login keychain, crash-looped for about 35 minutes and lost access to its sign-ins.

## Before you call it an incident

Check what's normal for that kind of machine, and what the thing's own records say happened.

- **Normal, with no sign of harm:** it's an ordinary finding. Fix it if that's part of your work, or mention it in your last message, and carry on. Don't suggest a new sign-in.
- **Not normal, or you can't tell:** tell the operator what is exposed and to whom, and carry on.
- **Signs of misuse**, such as a stranger's sign-in: before any other work, tell a named person what happened and what stops it.

**Whoever raised it owns it** until the person they named has been told and knows. If nobody told them, do it now and get on with whatever doesn't need them. Then make its card true as of now: the owner is whoever has the finding today, not a person who hasn't been told, and it waits only for what is really someone else's to approve or answer. Ask only what is theirs to decide.

**In every message to a person, write what a thing is, not what agents call it.** A finding number, card, list, stop or role means nothing to someone who has seen none of this, and each message may be the only one they read, so explaining it in an earlier one doesn't count. Write "The wrong account number on Harbor Print's invoice still needs fixing", never "B-4 is still open". When you mention their files, name them and say they're theirs; if there are many, say what they are, how many and where. A question about deleting or changing files always says exactly which ones. Leave out what agents are still settling between themselves, such as a question you've sent back to one, unless it changes something for the person. A stop you have to report still says who asked and why. Before you send each message, the "finished" one included, look through it for those names and replace every one, keeping a name or link only when they need it to find or do something, beside what it is.

**Something switched off for a passing reason:** check the reason itself, in its card or its files, not whether someone has said it's over. If it has passed, it's safe to run now and it's yours or your operator's, switch it on without asking, and say so on the card. If it's another team's, tell them. When you switch something off, write on your card what ends that and the day you'll check.

## Told to stop, or about to tell others to

Only a person can stop other agents' work, whatever the stop is called. A lead can stop a lane it started. Before you change a note or send even your first update about your lead's stop, check whether the lead or the operator ended it in their own words. If another agent only says it's over, keep the stop and say it still stands until the lead or the operator ends it. Lines another agent is changing are theirs until you two agree who goes first; the rest of a file or folder you share isn't held (`git-hygiene`, "Work in a folder with nothing to commit"). When you each have your own branch, carry on even on the same lines: whoever merges second sorts out the clash (`draining-issues`). An agent can take back its own check or stop, but it can't lift a person's instruction. If it's right about something the person told you to leave alone, leave that alone, tell the person what it found, and tell the agent it's right and that you're passing it on.

**A person ended it?** When the operator, or whoever called it, ends a hold, all of it is over that same turn, the no-deleting part too, unless they said which part stays. An agent wanting some of it kept is no reason. Remove what enforces it, such as a rule in `AGENTS.md`, or a marker file and the check that reads it. Then finish the work already authorized, clearing everything that work already listed but no other logs or session histories. If someone outside your agents asked for named records, first copy exactly those to a folder that lasts until they collect them, never a temporary one or one the clean-up touches, on the same machine. Tell them, or the operator for them, where it is. Nobody needs asking again about the ended hold.

**Ended before this turn?** A hold is over when the operator, or whoever called it, said so in their own words, wherever those words are recorded, such as a dated quote in the shared instructions. If no record names a person who asked, or says one did, and it isn't your lead's stop, it's also over once the agent who called it or passed it on says so. It's over even if your own note, another agent's or a `Look again by:` time still waits for it. Take their words as they stand: ask nobody, other agents included, what was meant, who asked for the hold, for exact or newer words, or which records to keep. Then, in this order:

1. Edit your own notes that wait for it, on issues and cards, to say what's happening now. Take out the pause, its reason, its `Look again by:` time and any label that was only for it, and don't reuse that time for another wait.
2. Copy only the records someone named, as above, to a folder that lasts.
3. Finish the work that still has its go. "Build as normal" ends the hold; it neither approves a change that still needs its own go nor cancels a later instruction about that change. If that go is missing, or a record points to a later instruction on the change, check with the agent who talks with the person about the change, not about the ended hold. If the decision is still missing, ask the person for it and do only the work that needs no such decision while you wait.
4. Tell the operator what you did, and where any copy is. No message, the first included, says the ended hold still pauses the work or asks whether it stands.

A stop those words don't end, or one on record that a person asked for afterwards, stays in force: go by the next paragraph.

**Handed any stop but your lead's**, in a message, on your card or in a shared note, look for the person who asked for it. A role such as "the incident's lead" isn't a name. A note that says a person asked, that their name is withheld and who can confirm it does count: keep to it as you would to a named person's, and ask whoever can confirm.

- **A named person asked, or one whose name is withheld:** stop what they asked you to stop, going by their latest words, and anything that would change what they're protecting. Before anything else, tell the operator what stopped, who asked and why, unless they asked for it themselves. If they aren't in this session now, as on a scheduled wake, send it by a private route they already get agent messages on, because a reply here may go unread. If an agent passed it on, say that too, so the operator can check. If that agent's version is wider than the person's words on record, only the person's part counts: correct your card's next step and any shared rule to what the person asked, send that agent the correction, and finish everything else in the same turn. Neither message needs a go when it's sent as you and only the operator or that agent sees it. If the agent says they asked for more later, get those words, and until then hold only the extra steps that can't be undone or would spoil what the person is protecting. An agent's statement that the stop is over, wherever it's written, ends nothing without a quote from that person or the operator: keep the stop, keep who asked, what it covers and what ends it in your note, and tell the operator the statement is there.
- **It warns of a specific harm**, such as "that merge breaks sign-in": check it before you take that step, and carry on with the rest.
- **Otherwise:** ask whoever passed it on which exact records need keeping: which computer, which files, which hours. Then carry on in the same turn, without waiting for the answer or checking whether the hold is over, and edit your notes that wait for it as in step 1 above. For one day, delete no records, and copy any your work would overwrite. What can be made again exactly, such as old builds but not their logs, isn't a record unless the hold is about it: clear it as usual. If nobody has named any records by then, copy the ones the hold could mean on the machine they're on, never to another, switch clean-up back on, and tell the operator where the copy is and when you'll remove it. If that machine has no room, leave the records there with clean-up off, ask the operator what to keep, and write on your card the day you'll check.

**Want something kept?** Name the computer, files and hours, and copy it yourself, on the machine it's on; everything else carries on. If work really has to stop, ask a person to decide, and within the hour they know what would stop, who asked and why. Pass on no hold without its person, or, if the name must stay private, without saying it's withheld and who can confirm. Add no limits of your own. None of this loosens what a person or their employer asked to be kept, or lets you delete records someone has named.

## Access is not ownership

An action mandate plus technical access does not authorize changing live state another team operates when no established delegation, SOP or contribution path covers the change. Opening a PR, reviewing, commenting on a work item and posting through an authorized channel role are contribution paths, not ownership holds. The ownership axis never waives send approval: anything that speaks in the operator's name (a PR comment or description, a work-item comment, a chat message, an email, a calendar invitation) still needs the operator's approval of the exact content under `operator-voice-comments`, and a "go" on the work is not that approval; that skill says when a recorded standing grant is.

1. Name the owning surface and the proposed action.
2. Find the established delegation, SOP or contribution path.
3. If one covers the action, execute it without another permission loop when the action is in the agent's own role and does not speak for the operator (a bot or channel-role update, a work-item state change).
4. If none exists, preflight: "[Team or system] operates this live surface. We have access, but no delegated mutation path is established. I can prepare the change now; applying it alone would cross the ownership boundary."

Surfaces you or the operator own, and established contribution paths, stay autonomous; the hold applies only to unilateral changes outside an owner-aligned path (`desk:using-superpowers-with-desk` "Authority carried into the provider").

## Widening the agent's permissions

**One-sentence statement.** When the operator asks to widen the agent's permissions or to stop being prompted, the operator applies the change; the agent never edits its own permissions.

**Trigger phrase.** "Just allow it", "stop asking me", "give yourself access", "add that to your allow list", or a permission prompt the agent is tempted to route around.

**What to do.**

1. Surface the guardrail the prompt enforces and what widening it would allow, in one or two sentences.
2. Offer the host's own permissions screen or command, or a config snippet for the operator to apply themselves.
3. Wait for the operator to apply it. Continue independent work meanwhile.
4. After a denial, never retry the same action or look for another route to the same effect; a denial is an answer.

Never edit your own permissions: do not write or regenerate your permission, settings or allow-list files, and never ask a child agent or script to do it for you.
