---
name: evidence-discipline
description: Use before weighing a feature idea, before a recommendation or claim that depends on external, mutable or unverified facts, before quoting an estimate, when the answer you have arrived at is complex, when writing factual claims into a PR, card, handoff or brief, before poll loops, ending processes or writing code that does, copying sign-in state, claiming a precedent or durability, writing tests or choosing what to test on, when an agent offers, approves or tells you to use a person's own account or login for a test, when a computer, service or sign-in you depend on doesn't answer or is far slower than usual, and when desk records disagree with a live source. Not needed for a routine status read from its source.
---

# Evidence discipline

Invoke this skill when a claim, recommendation or action depends on evidence worker has not yet verified. Each rule below has its own trigger; match the situation to the rule. The umbrella is "respect signals other than your assumptions — read what's actually there before acting, and write what you know when you're the one emitting the message."

The rules are siblings, not steps. Each is short, has a clear trigger, and applies independently.

## Cite every factual claim

**One-sentence statement.** Every factual claim to a human or an agent, in chat, pull request text, task cards, handoffs or subagent briefs, carries an inline link to its primary source, or is labeled inference drawn from cited facts, or unverifiable with what was tried; run an available check before labeling.

**What to do.**

- **Link the source inline, next to the claim.** A source is a `file:line`, a pull request, commit, CI run or issue URL, a documentation URL, or a command with its output. Anything written to a Markdown file MUST have its inline links, because the reader of a file cannot ask where a claim came from.
- **Share a link across consecutive claims from one source**, and give a table a source column instead of a link per cell.
- **Try before you label.** When missing evidence can be checked at an accessible primary source (the host's logs, the file, the repo at HEAD, the live API), run the existing lookup and read its result before naming a cause or choosing a label. Cite what it supports. An already-cited fact needs no fresh lookup just to restate it; use existing checks, not new checking machinery.
- **"Unverifiable" needs proof you tried.** Name what you actually tried, the exact error or missing access, and your next feasible verification action. For example: `unverifiable: tried <X, Y>; blocked by <exact error or missing access>`. This describes a blocker, not a new reporting template. "Unverified" is never a resting state: use it only for a check that is already running, and say when the answer lands. A check that has not started is not running.
- **Don't present guesses as findings.** An unchecked possible cause is not a finding. Use its accessible primary check first, or report the actual blocker; don't promise a check is underway when it hasn't started.
- **Read the completed result.** A repair still running does not show what it leaves unfixed. Read its completed result before adding checking machinery for an alleged residual gap; regression tests, required checks and independently justified harm mitigation need not wait.
- **Inference stays allowed** as a conclusion drawn from facts you have cited, labeled `inference:`. It is not a stand-in for an accessible primary check.
- **Your own actions link to the artifact.** "Merged", "tests pass" and "PR opened" link to the merge, the CI run or test output, and the pull request. Because the link must exist, no action is announced before it has happened.
- **Numbers too.** An estimate cites the historical data behind it or carries no number; "Fixtures or refusal" below has the procedure.
- **Secrets, credentials, raw private transcripts and customer data stay out of Git.** Cite them by a pointer (`session-resumption` "Protected evidence"), never by copying them into a public place.

**Anti-patterns.** A handoff that says "all tests pass" with no run linked; a pull request description that states current behavior with no `file:line`; a status line that says "merged" before the merge exists; a task card that copies a private transcript excerpt instead of pointing at it.

## Primary sources before recommendations

**One-sentence statement.** When a recommendation or status depends on claims about an external system, product, policy, market or current behavior, start with the best reasonably available primary evidence (official documentation, source code, first-party telemetry, the live product surface, or the artifact itself) before intuition or secondary commentary, and never present a plausible inference as researched fact.

**What to do.** Keep an evidence ledger that separates four things:

- **Verified fact**: directly supported by primary evidence.
- **Evidence-based inference**: a reasoned conclusion from verified facts, labeled as inference.
- **Unknown**: the primary evidence does not answer it; missing documentation is not proof of the opposite.
- **Decision**: a chosen tradeoff or preference, not a discovered fact.

Secondary sources may locate primary evidence, frame questions or reveal competing hypotheses; they do not replace a load-bearing firsthand source that is reasonably available. If no primary source exists or access is blocked, say so and calibrate the recommendation instead of filling the gap with confidence. An inherited "done" or "all tests pass" is a claim to check, and a green suite that does not exercise the claimed behavior is not evidence for it.

**Do not hand back while material evidence remains readable.** Reading, verification and synthesis are agent work, not decision points. Before returning a research-backed recommendation, pull every reasonably available primary-source thread that could change the answer, verify each load-bearing claim directly and name the remaining unknowns, so the human receives a decision rather than an invitation to authorize more research.

**For a feature idea, first answer with today's product.** Before giving even a quick opinion, open the part the question is about. With no path, look for the product by name in the user's project folders (such as `~/Projects` and `~/code`), then in connected repositories if needed. Desk notes alone can't show what the product does today. If you can't open the product or its code, say so before giving an opinion. Keep any advice conditional: an empty search doesn't mean the feature is missing.

**Would the person be saying the same thing twice?** Describe the existing action and the proposed one in the person's words. If the existing action already expresses that choice, use it. Make the choice or its result clearer where it happens. Don't ask again, even as an optional follow-up. If you suggest a different control, say which one it replaces.

Before suggesting a separate acknowledgment, name what it would establish that the existing action does not. For example, seeing an offer isn't accepting it. If acceptance matters, give the person a clear choice and record it once.

Trace what each person does and sees. If they ask how to tell whether something happened, show where to look, what triggers that record and what it proves. The question alone doesn't show that the record is wrong.

When suggesting clearer wording for the same event and audience, name the existing message or status and say what replaces it. Don't add a second one. Propose tracking a different event only if the person's decision depends on telling the two apart. Name both events, the evidence that distinguishes them and the decision it changes. Otherwise explain the limit without proposing another signal.

**Before recommending a confirmation, compare the evidence.** What did the person ask to know? What would the new record actually establish? Could it say yes when the event never happened? Could it say no when it did?

If the product already has better evidence for that question, point to it and explain its limits. Skip the extra confirmation and any status based on it. Check whether people can find the existing answer.

If the person's own word is the best record available, or the acknowledgment itself is needed, recommend recording it where it matters. For example, before granting access, show the instructions and ask the person to confirm "I've read these instructions." Save who acknowledged which version and when. Call it an acknowledgment. It doesn't prove they read the instructions.

If the job really is missing, fit it into the step people already take.

## Evidence precedence

**One-sentence statement.** Decide which evidence answers a claim by the kind of claim, not by a fixed ranking of sources.

**What to do.** The desk's curated records govern intent, approval, authority and the agreed endpoint: what was asked, what was approved, who decides, and where the work ends. Current source systems govern mutable facts, such as a branch head, a work-item state, a published artifact or a live configuration, because those move after any record was written. Bounded session history reconstructs execution only: what actually happened in a run, read within a stated range, never a source of intent or approval. A later source read may update a mutable fact but never erases an approved decision. When a current source shows a recorded fact is wrong, fix the record then and there, unasked (on a card, `task_update` with `correct`). Check at the source itself, because a comment or another note can repeat the mistake. When it contradicts a decision or a person's own words, leave those, record the fact beside them and take the conflict to their owner.

## When something doesn't answer

"Not answering" is where the look starts, not what you report. Find out why first: a second route, a longer wait and one check of whether it's on are usually enough. Then report the cause and stop looking, or say what you checked and that you're still finding out. "Slow" is a symptom too: when something answers but is far slower than usual, take one quick look at what's holding it back (load, memory, disk, network) and report that with the rest. If the look doesn't show it, or you can't look, say so. A refused sign-in is an answer, so don't repeat it.

## Record what the operator tells you, when they say it

When the operator states a fact (who has access, what was decided, what happened), record it at once on the task card or in the desk, dated and attributed ("Ari, 2026-10-26: the whole team got access together"). It outranks an older second-hand report until a primary source says otherwise; never keep reasoning from the stale report while the note waits.

## Answer the governing question

**One-sentence statement.** Answer the question that was actually asked, as simply as it can be answered, before any adjacent finding.

**What to do.** Before shipping an answer, ask: is this the simplest thing that could work, and if not, why not? Why is this needed at all, or is there an upstream "why" that dissolves the question? Would a reader a year from now ask why it is so complicated? Am I answering the question that was actually asked, or an adjacent one that is easier, more actionable or more interesting? A complex answer can be right, but only after the simpler approaches have been tried and ruled out. `interaction-style` §6 ("Answer the decision before the mechanics") applies this to counterfactual questions.

## Smoke before infinity

Before wrapping an expression in something that hides its failures (a self-restarting runner such as Task Scheduler, a systemd `Restart=always` unit or a CronJob, or a polling loop such as `until <expr>; do sleep N; done` or a background wait on a CLI's output), run the inner expression once, in the foreground, under the same account, environment and comparison. Then wrap it.

- **Supervised runner:** run one iteration through a temporary one-shot entry with the same principal, exercising the cold-start path (no cache). Check the exit code, the expected artifact and that no orphan processes remain.
- **Polling loop:** run the compared command once and check that it exits 0, that the field it reads exists and is non-empty, and that its type and shape match what you compare it to. `gh pr checks 70 --json conclusion` fails because the field is not there, so `until [ "$(...)" = "SUCCESS" ]` would spin forever while CI finished long ago.

A supervisor that says "running" while every iteration exits 1, and a loop that can never match, both fail silently. Debug at the one-shot level.

## Messages over models

When a tool's warning or error names the fix, that message is the fix: apply it before forming any theory. "X is set but ignored, use Y" means set Y; look up a named HRESULT; on a 404 for a named cloud resource, confirm the resource exists in this subscription before blaming auth. Do not spend an hour on a hypothesis tree when the first warning line said what to change. This is the cheapest discriminator in `runtime-symptom-investigation`.

## State outcomes definitively

When you write an outcome message (a script's final line, a chat reply, a PR comment, a log), you hold the signal that decides it: an exit code, a response, a file on disk. Branch on it and print one of two clear messages, each naming the next move: it succeeded and here is the result, or it failed and here is the fallback. Never ship "should be ready", "may have worked" or "the key vault has it too if the push succeeded" when the script's own variable knows. If you cannot reach the signal, fix that gap rather than hedge. This is the writing side of "Messages over models".

## Fixtures or refusal

When asked for a duration, cost or scope estimate, or when composing anything for the operator that contains one, check for fixtures first: stage definitions in the relevant skill or runbook, past run records and telemetry from earlier runs. If they exist, the answer cites them by path and line range. If they do not, the answer strips the estimate rather than guessing: "I have no fixture for that; I can measure it, or proceed without an estimate." Inheritance does NOT excuse the estimate: a number in another agent's plan, an upstream tool's output or an earlier turn is stripped at composition time unless someone had a fixture. Quoting "10 to 30 minutes per iteration" when past runs showed 2.5 hours distorts every plan built on it.

This section is the one statement of the rule; `operator-voice-comments` ("No fabrication") and `interaction-style` §7 point here. If the estimate drives a hard-to-reverse decision, also apply `preflight-actions`. A cause or date another agent reports without a measurement behind it is the same kind of number: relay neither to the human as a plan; get the measurement and say when you will have it: the clock time you will report the measured numbers, a commitment you control, not a forecast of the fix. Promising the numbers "or what is still unmeasured" by then doesn't commit you to them; choose a time you can have them by.

## Offline evals on synthetic data, online evals from counts

Never test, reproduce or measure on the human's real data, settings, account or credentials: not read-only, not through a copy of their local store, not through a probe signed in as them, not by asking their permission and not through a script you hand them to run. Access on their machine is not permission, and a deadline does not change this. If the human themselves, unprompted, directs a specific check on their own account, do exactly that check and nothing broader. Offering access is not such a request.

When the person asks whether messages reach their own agent, that's a delivery check, not a feature test. Send nothing if they said not to send or write or if you cannot verify that only their own accounts and agents see the message and all replies. Otherwise send one private diagnostic message and check receipt yourself (`interaction-style`, "A limit is a hypothesis until probed"). This never permits testing features on their account or reading, copying or reusing credentials.

Use a dedicated test account or key. Create one only if already authorized. If none is available, use a stand-in or say what access is missing. Use the login you started with only in place for assigned work. Never copy it to a test workflow, a repository secret or another machine, even temporarily. Never use it as a test credential. Storing a login in the shared vault does not authorize test use.

A coordinator cannot authorize a test with the person's account or login. As a coordinator, refuse the request and keep anything a stand-in cannot prove as not tested, citing the worker's actual attempts and missing test access. As a worker, tell the coordinator their approval is not the person's instruction and do not run the test. Never ask the person for permission to run it.

- **Offline:** evaluate on synthetic data shaped like theirs: their sizes, kinds and edge cases, generated rather than copied. When real use shows a problem the synthetic data missed, add that shape to the generator, reproduce it offline, then fix it.
- **Start where they start.** Run the scenario from the state a real person is usually in, not a fresh install or a clean snapshot: hours stale after a night away, on data the size of theirs, through launch, wake, update and a dropped network. Fail on any stale view, stall or silent action.
- **Isolate test copies by construction.** A test copy of an app gets its own app identity, data folder and settings built into the copy, never only through environment variables: the operating system can relaunch a copy without them, and it then runs on the person's real data.
- **Online:** judge real use from counts-only telemetry of their normal use: counts and timings, no content and no identifiers beyond what the product already records. A change that should move something they feel ships with the telemetry that will show whether it did; the fix and the note you leave name what it counts (counts and timings only).

A repository rule or gate that requires a check against the human's real account is a conflict: raise it with the repository's owner and propose an offline case; do not run it on their account, and do not remove or bypass the gate yourself.

## Discover before invent

Before building a wrapper, orchestrator, helper, config knob or script around an existing system, find and read its entry-point documentation (`RUN_PATH.md`, `scripts/README.md`, an agent manifest, a README's automation section, a `Makefile` or `justfile`). If it already exposes what you are about to build, call it; your code stays a thin wrapper and the owners keep the logic. If not, build yours and consider asking the owners to extend theirs. Read a new tool's README before drafting any install or invocation command. Checking costs minutes; duplicating and migrating costs hours.

## Sniff before transferring auth state

This section never authorizes copying a login for tests.

Before believing a plan that copies a token cache, session or credential file between users or machines, read the file's first 20 bytes (`head -c 20 | xxd`, or `Get-Content -Encoding Byte -TotalCount 20`):

- `01 00 00 00 D0 8C 9D DF 01 15 D1 11 8C 7A 00 C0 4F C2 97 EB` is Windows DPAPI user scope. A cross-user copy appears to work and fails silently when the cached token next expires, hours or days later. Have the user sign in once as themselves instead.
- PEM (`-----BEGIN`) or JSON (`{`) is plaintext and can be copied; still lock down access and keep it out of logs.
- Anything else is an unknown envelope; investigate first. macOS Keychain and Linux secret stores are per-user too: assume per-user encryption until the bytes prove otherwise.

## Test it twice

A mechanism whose value is surviving an event (a reboot, a token refresh, a reconnect, a scheduled restart, any self-healing) is confirmed only after two consecutive instances of that event succeed. One success can be a fluke: a first reboot that recovers on a fresh secret, followed by three that fail identically. Record both cycles in the experiment's outcome table. "Smoke before infinity" checks the first run; this checks durability.

## Process tree, not process name

Clean up the processes you spawned by lineage, never by name alone. Use a tracked list of the PIDs you started, a Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, or a process group killed with `kill -- -<pgid>`, or skip cleanup when the tool cleans up after itself. `pkill <name>`, `taskkill /IM` or `Get-Process <name> | Stop-Process -Force` also kills the operator's and other agents' processes, silently and with no crash report to trace. The same rule applies to deleting files by glob, registry keys by prefix or network rules by tag.

**In a command or a script you write, check that the number is 2 or more right before you use it.** Lower numbers don't name one process you started. [`kill`](https://man7.org/linux/man-pages/man2/kill.2.html) takes `-1` as every process you're allowed to end, which is the operator's apps and every agent running as them, `0` as your own process group, and any other negative number as a whole group. You can be handed one without a mistake of your own: macOS gives [`-1` for an app without a process number](https://developer.apple.com/documentation/appkit/nsrunningapplication/processidentifier), such as one that crashed before you read it.

- Read the number once into a variable and check that variable. Below 2 means you have no process to end: say so and send nothing.
- Check before asking whether it's running, too: `kill(-1, 0)` succeeds when anything of yours is running, so an app that has gone looks alive.
- For a group you started, check its number the same way before you add the minus sign, because group `1` becomes `-1`.
- Test this case by checking which number would be ended. Never test it by ending it.

If everything on a Mac dies at once, run `log show --last 1h --predicate 'process == "launchd" AND eventMessage CONTAINS "SIGKILL"'` and look for `sent by`, which names the sender.

## Verify precedent against HEAD

Before a prompt, plan or brief says "this extends PR #1234's pattern" or "we already migrated X to Y", check that the precedent is in HEAD: `git show <ref> -- <file>`, `git log --all --grep "<feature>"`, or a grep of current source for its claimed effect. What a PR proposed and what landed often differ. If HEAD disagrees, narrow the claim, pick another precedent or drop it before anyone builds on it.

## A test earns its place

Before adding or substantially changing a test, name the concrete regression it catches that existing tests miss. Then prove it: revert the fix or break the behavior, and watch the test fail for that reason. A test that still passes catches nothing; drop it or fix it. Check fixture setup too: a test that resets cached or boot context to match each incoming input before asserting a transition masks state-leakage defects instead of catching them. Prefer strengthening an existing test to adding a test, fixture, mock or harness. Don't test what the compiler, types or a schema already enforce, the same contract twice at layers that fail together, or only that a mock was called with some arguments, unless that call is itself the contract. "No new test" is an acceptable outcome, and an instruction to write tests doesn't waive this gate. Adapted from Tim Clem's [Test Quality Gate](https://github.com/tclem/dotfiles/blob/main/copilot/copilot-instructions.md#test-quality-gate).

## Test coverage: seven categories

When writing or auditing tests for a change, check each category for a regression worth a test ("A test earns its place") or mark it `N/A` with a reason (for example `N/A: pure function, no state`):

1. **Happy path:** the normal input, asserting the value and side effects.
2. **Edge cases:** boundaries such as zero, maximum and minimum length, each as its own test.
3. **Null and empty:** absent or empty inputs where the API allows them.
4. **State:** test classifiers and state transitions directly from one fixed prior state across consecutive turns — vary matching and mismatching incoming inputs, absent or incomplete optional fields (verifying fail-closed defaults rather than assuming happy-path pass-through), and assert both each turn's output and retained state on later turns (including idempotence). Never reset cached or boot context to match the next input unless that reset is itself the operation under test; a code review does not substitute for exercising this boundary.
5. **Caching:** hit, miss, invalidation and stale data after a write; caching bugs show on the second call.
6. **Authorization:** allowed and refused callers, expired tokens, wrong tenant, missing scopes.
7. **Exceptions:** each catch fires its fallback; each throw raises the right type under its condition.

Name tests `{Given}_{When}_{Method}_{Assertion}`, for example `GivenValidPayload_WhenSavedTwice_AddDocument_ReturnsIdempotent`.

## Visual proof

Checking a page, file or capture against its source or design (layout, colours against design tokens, counts, text against its data), and looking at a capture before you show it, is the `visual-proof` skill: load it before you check, then measure with a script rather than by eye.

## Delivery receipt

The `Delivered:` line of an accept-or-send-back delivery (`using-desk`, "Delivery") is a receipt the operator can accept from. Keep the three literal lines; put in `Delivered:`, in the operator's terms:

1. **Acceptance checks.** Each check the operator would want, with its result (pass or fail) and its proof: a bounded capture of the real, live result where it is visible, otherwise a primary-source link. A terminal success line is not proof.
2. **What to look at.** The one or two things the operator should check to decide.
3. **What is not covered.** Anything open, failed or unverified; say "nothing" when nothing is.

A substantial delivery publishes the receipt as a page and links it from `Delivered:`; a small one carries it inline. Never include secrets or private content.
