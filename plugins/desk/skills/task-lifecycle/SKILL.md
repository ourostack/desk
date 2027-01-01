---
name: task-lifecycle
description: Use when a task changes state, or to decide whether new work is a new task or another iteration.
---

# Task lifecycle

> Boot: Desk ran its boot at session start; its result is the `Desk boot` text in your context or in your first Desk tool reply. When the operator picks a task, call `task_focus` for it: its reply carries the task's push route and repos. A child agent with a bounded brief follows its brief and ignores the boot's instructions.

Invoke `desk:using-superpowers-with-desk` for engineering, at its `start` entry for new work and at its `material-redesign` entry when an approved outcome changes design or scope materially. This skill owns Desk state transitions, not a second implementation lifecycle; Superpowers consumes the existing task, approval, plan and terminal boundary.

Every task moves through a state machine with 8 states. The `status` field in `task.md` tracks the current state.

## States

| State | Description | Workflow phase |
|-------|-------------|----------------|
| `drafting` | Clarifying scope and choosing the route; a clear task can remain task-card-only | `work-orchestration` |
| `processing` | Writing code, running tests, implementing | Selected Superpowers execution skill |
| `validating` | Verifying the approved delivery endpoint, including authorized PR/release/smoke work | `superpowers:verification-before-completion` through the Desk adapter |
| `collaborating` | Human gate — waiting for operator input or a required approval, never for acceptance of finished work | Paused for human |
| `paused` | Suspended at the operator’s request or for a verified blocker that no pull request, release or date will end | No active work |
| `blocked` | Only a person can decide or do what's left. A wait for a pull request, a release or a date stays `processing` or `validating`, and its step says `Waits for …` | No active work |
| `done` | Terminal delivery verified and archived | Terminal |
| `cancelled` | Abandoned by operator | Terminal |

## Done is a delivery

A live terminal `task_update` result or explicit `task_focus` reinspection carries `archive_due: { track, slug }` and `archive_next_action`. The owning main agent calls the normal `task_archive` tool with that key before final delivery, then inspects the actual result. The cue itself performs no move, grants no ownership and records no acceptance. Keep an existing unsigned signoff packet intact. An archive refusal or `archive_pending` is unresolved: follow its named repair/next action, retain the actual path, and never claim archival from the cue alone. Already-archived and nonterminal cards carry no cue; this is not a global boot scan.

Done is a delivery, not an acceptance. The task is accepted only when the operator says so.

- Deliver only once the task is deliverable: every completion check it promised has passed and the task is at `done`. Before that, tell the operator what is left instead of asking for acceptance; `task_signoff` refuses a task that is not delivered.
- When you move a task to `done`, `task_update` and `task_archive` answer with `signoff: "delivered_unsigned"`, `signoff_packet` and `signoff_note`. End the operator delivery with `Asked: <outcome>`, `Delivered: <result and proof>`, and `Accept or send back?` on separate lines, even when the operator is away. Keep the labels and final question literal; adapt only the outcome and proof wording, and make `Delivered:` a receipt (`evidence-discipline`, "Delivery receipt"). Until that reply is sent, preserve the literal lines as a required next action in any compaction or handoff summary, never as optional. Archiving an unsigned, evidenced delivery repeats its existing packet without recording another delivery or acceptance. Do not wait for the answer and do not ask again in this session.
- A delivered card waits on nobody. Move finished work to `done` and archive it without holding it open for acceptance (a check agreed at go that is itself their choice or approval is unfinished work, at `collaborating`), clear its old blocker, and never write a next step that waits for the answer. When none comes, nothing more is owed: the card stays `delivered_unsigned`, which is not a blocker, and silence is never recorded as an acceptance.
- When the operator answers, in chat or in any words that clearly accept or refuse this delivery, call `task_signoff` in that later turn, never in the turn that delivered. Give `outcome: "accepted"`, or `outcome: "refused"` with `reason` (the operator's reason: `not_what_was_asked`, `defect`, `changed_ask`, `incomplete` or `other`) and `return_reason` (your own reading of the cause, one of the four in Returns). The answer carries one sentence to say back to the operator.
- Desk records the call as the operator's answer and does not check which turn made it. Repeating the same answer changes nothing; a different answer replaces the one held.
- A refusal sends the task back to `processing` (an archived card is brought back first) and is recorded as a return. `task_create` refuses a slug that exists in the archive; to work on that task again, bring it back with `task_update` (`unarchive: true`), then `task_update` with `return_reason`.
- Session start lists the delivered tasks still waiting for an answer. Raise them once, together, after you have done what the operator asked, and record each answer with `task_signoff`.
- A child agent never calls `task_signoff`; it reports to the main agent.

## Returns

A return is any move that sends work back. Desk records it on the card (`returns`) with a reason, so rework is counted honestly. Do not hide a return by editing the card.

Which moves need a reason:

- any move out of `done`;
- any move to `drafting`, `processing` or `validating` that ranks below the furthest the task has reached since its last return (the order is `drafting`, `processing`, `validating`, `done`). Moves into `collaborating`, `paused`, `blocked` or `cancelled` are never returns unless the card is at `done`.

Give `task_update` a `return_reason` with such a move. Without one the task still goes back, and the card records the return as `unknown`; `return_note` in the answer says so, and calling `task_update` again with only `return_reason` fills it in. The answer carries `return_recorded`. The reason is one of:

- **`agent_error`**: you got it wrong.
- **`changed_ask`**: the operator changed what they want.
- **`new_information`**: something nobody knew.
- **`external`**: something outside the task broke.

Honesty is the point. When the operator refuses a delivery, your reason is compared with the operator's. A disagreement is counted, not punished: it shows where the work and the operator read the cause differently. A return whose deciding reason is `changed_ask` does not lower first-pass yield, so there is never a reason to call an agent error a changed ask. Desk also records when the return was caught (in the task, at review or after delivery).

## One job is one task

A job is one outcome, one durable task. When you start or switch to an outcome, declare it with task_focus; everything you and your subagents do until the next declaration is that task's work. That one task holds the job for its whole life. A follow-up, a re-review, a retry or a second attempt at the same outcome is a new iteration of the existing task (`directory-structure` "iteration-directory rules"), not a new task, even when it arrives in a new session or after the task is `done` and archived; `start-task` says how to reopen it. A genuinely different outcome that grew out of the work is a new task, linked from the old one with an `origin_note:`.

`desk_doctor` reports `duplicate_job` when two live task cards reference the same pull request. Fold them into one: keep the task that holds the most history, move the other's iteration folders under it with Git, and archive the emptied card, under the tidying rules in `interaction-style` section 2.

## Resuming a task

An outcome that takes several pieces of work is still one task: keep its pieces as rows of the card's `## Steps` table (see `task-card-format`) rather than as separate cards, and record each change with `task_update`'s `step` input. Resume from the steps boot shows as ready, and do not move the task toward `done` while steps remain that are neither delivered nor dropped: Desk derives `in review`, `merged` and `delivered` from each step's PR, and closing the card with `evidence: { kind: "steps" }` lists any step that is not delivered or dropped as a gap.

"Resume `<task>`" means report the task card's recorded state (its `status` and the next step already written there) and continue exactly that step — not a different task, and not a silently reinterpreted scope. The main agent declares the task with `task_focus` the moment it picks it; to leave task work for a side conversation, call it with `clear: true`, which also stops the no-focus hint.

Never declare completion without evidence: an agent that has not finished the recorded next step must not report it done, set `status: done`, or write a "Completed work" section describing tests, merges or reviews that did not happen. Desk does not stop a move to `done`: it checks the `evidence` you give and writes whatever it can't confirm on the card and in the lines the person reads. A card that lists `repos:` is shown finished by a PR or pushed commit in those repos; `task-card-format` "Evidence on `done`" has the details, including local-only repos. When `task_update` or `task_archive` answers with `done_gaps`, fill the gap, move the task back if the work isn't finished, or tell the person plainly what is missing. A commit in the desk itself never counts, and `non_code` evidence never points at the task card. If the PR cannot be opened or the push is refused, the task is not done: push, open the PR, or leave it at `validating` and tell the operator the commit sha and what is missing (`blocked` or `collaborating` when the work itself is unfinished); never write a plan or evidence file to stand in for it. Genuinely abandoned work moves to `cancelled` (`task_archive` `outcome: "cancelled"`), which needs no evidence. A note, commit message or reply that says tests pass names the command that ran them (for example `python3 -m unittest`, exit 0); a pass claimed with no command behind it is invented progress.

Every write to an existing task card goes through `task_update`: `note` records what actually happened as a dated line under `## Progress log`, `next_step` replaces the recorded next step, `frontmatter` changes status and other fields (a status change also moves the task's row in the track card's Tasks table, when the table is in the `track-card-format` shape), and `body_append` adds text. A hand edit skips the commit, the track row and the checks, so keep it for a card whose frontmatter no longer parses. The desk's pre-commit hook shows a note on a hand `git commit` that adds or modifies a live card. A note is only a note: progress claimed without a pull request or check behind it ("push routing confirmed") is invented progress, and the task is finished only by `done` with evidence. When the recorded next step is unclear, blocked, or contradicted by what you find, say so and move the task to `blocked` or `collaborating` rather than guessing.

When work is committed but the card is not `done`, the reply says the task's real state: "committed <sha>; task is at `validating`; next: <the card's next step>". Never write "Done" or "completed" over a card that is not `done`. A `task_update` that adds a note or changes the status without `next_step` answers with the card's current next step and says it was not touched: update it if this work changed it.

## Checkpoint types on transitions

Each transition's checkpoint type says how the human takes part at that gate.

| Transition | Checkpoint type | What it means |
|------------|-----------------|---------------|
| → `drafting` | NOTIFY | Entry point; the agent creates, names and files the task itself (`start-task`) and says so in one line; no approval of the name or track |
| `drafting` → `processing` | AUTO | The existing alignment receipt records the agreed outcome, definition of done, and explicit go-ahead. New work without it stays in alignment; a clear task or completed plan alone is not authorization. |
| `processing` → `validating` | AUTO | Implementation is complete; record the authorized delivery ref and open a PR only when repository policy calls for one; no new human go |
| `validating` → `done` | AUTO | The selected Superpowers implementation owner verifies the agreed terminal state through `verification-before-completion` and the recorded repository policy, including applicable release/install, consuming-surface smoke, resource dispositions and durable state. Normal merge tasks require the exact green merge; a preview-only task preserves its branch without main promotion. Explicit owner policies can still route a required approval through `collaborating`. |
| Any → `collaborating` | NOTIFY | Worker records the specific unsatisfied human gate and tells the operator what's needed; resume when that required input/approval is recorded, without another go |
| Any → `paused` | NOTIFY | Record the operator’s exact request or evidence of a verified blocker (one that no pull request, release or date will end) in `pause_reason` (see `task-card-format`). Leave a clear handoff. “Eventually” alone leaves work moving. |
| Any → `blocked` | NOTIFY | A person has to decide or do something; the worker puts the exact question in a step set to `blocked` |
| Any → `cancelled` | CONFIRM | Operator confirms abandonment; rare; worker doesn't auto-cancel |
| `done` → `processing` | NOTIFY | Reopen: another round of the same job (a follow-up, re-review or retry) continues the existing task; the agent records why in the card and says so in one line (`start-task`). Moving out of `done` is a return: give `return_reason` (see Returns); a refusal recorded with `task_signoff` is this move, made by the tool. |
| Any → `drafting`, `processing` or `validating`, below the furthest the task has reached | NOTIFY | A return: give `return_reason`, one of four codes (see Returns); say in one line what went back and why |
| `cancelled` → (terminal) | (n/a) | Terminal; no further transitions. `done` is terminal too unless the same job is reopened |

AUTO transitions proceed under the task's authorization; NOTIFY transitions explain a real pause. Do not manufacture a checkpoint because a planning document exists.

## Valid transitions

```
                    +---> collaborating ---+
                    |         ^            |
                    |         |            v
  drafting --> processing --> validating --> done
    |  ^          |              |
    |  |          v              v
    |  +--- collaborating   collaborating
    |
    v
  cancelled

  Any non-terminal state --> paused --> (return to previous state)
  Any non-terminal state --> blocked --> (return to previous state when resolved)
  Any non-terminal state --> cancelled
  done --> processing   (reopen for another round of the same job)
```

## State-change protocol

Keep task state current as work moves. Every transition writes the applicable durable surfaces in order. Commit messages are not a handoff: a new session must see current state, active branch, open PRs, blockers and terminal evidence from the task, track and mapped progress/rulings, without creating another state tree. Consume the adapter's mapped `progressPath` and derived `rulingsPath`; an explicit provider progress file is not replaced by a universal `doing.md`. When the map resolves to `task.md`, update it in place rather than writing a duplicate progress record.

### 1. Task card (`task.md`)

- Update `status` field.
- Update `updated` timestamp to ISO 8601 UTC.
- Body updates as transition dictates:
  - Transitioning to `processing`: add a "Current work" line pointing at the active branch and mapped progress record.
  - Transitioning to `validating`: record the authorized delivery refs and applicable PR URLs (one per repo in multi-repo tasks), with repo name, title and status; a no-push or local handoff endpoint does not require a PR.
  - Transitioning to `done`: move the PR list to a "Landed" section with merge shas and record applicable release/install, smoke, and cleanup evidence. For an explicitly unmerged terminal outcome, use "Delivered" with the preview or PR ref and its proof; never invent a merge. `task_update` (and `task_archive`, when archiving a task that isn't already terminal) takes `evidence: { kind, ref }` on this transition and lists what is missing as `done_gaps` (`task-card-format`'s "Evidence on `done`").
  - Transitioning to `blocked` / `collaborating`: a "Blocker" / "Waiting on" line with the specific reason.

### 2. Mapped progress/rulings (for `processing`, `validating`, `done` transitions)

Clear tasks can execute from the task card without a doing document. Update the mapped progress record, whether an explicit provider file, existing `doing.md` or `task.md`; retain historical artifacts without forking the active record. At minimum:

- Check off unit checkboxes (`- [ ]` → `- [x]`) for units completed.
- If the implementation owner produced a progress log at the top, append the current transition.
- On `validating`: record the applicable PR URL or intentional unmerged delivery ref and its remaining obligations.

### 3. Track card (`track.md`)

- `task_update` already sets the row's `State` cell to the new status when the Tasks table has the documented `Slug` and `State` headings; it does not touch the other columns. Track tools can only append to a track card's body, so a PR link goes in the task's own `note`, not in the table.
- If transitioning to `done`: move the row into the "Landed" section or strike it; track the merge. Use "Delivered" instead for an explicitly unmerged terminal outcome.

### 4. Commit + push

`task_update`, `track_update` and `task_archive` stage and commit the files they write themselves, exactly the paths written, as part of the call — no separate `git add`/`git commit` follows one of those calls. Update the mapped progress/rulings record with a Desk tool where one exists; when it's a hand-written file no Desk tool covers, commit it with `desk_save` (`paths`, `message`) rather than a manual `git commit`.

Each of those tools also schedules a background push after a successful commit, so nothing waits on it. Push by hand (`git push origin main` in the desk) when the push must land before something else, such as a handoff to another machine or agent. `desk_status({ detail: true })` reports `sync`: caught up (`blocked: false`, with `ahead`/`behind` counts and the last push time) or stuck (`blocked: true`, with `reason`/`paths` and `unpushed`, the number of local commits not on the remote), as of the last push or fetch; it makes no network call. While a push is stuck, each tool's `desk_note` says the commit is only local, how many commits are waiting and why; report that, never a push. Both pushes use the credentials already configured in the environment (an overlay's git-identity skill, an agent bundle's remote, or a personal setup).

### 5. Downstream triggers

- If transitioning to `done` or `cancelled` → invoke `archive-workflow`.
- A card that names `repos:` is finished by code in them (see `task-card-format`'s `evidence`). If the work turned out not to touch those repos, empty `repos` with `repos_removed_reason: "<one line>"` (recorded on the card as `repos_removed`) and finish with `non_code` evidence that is not the card itself; one call can do both. To abandon the task instead, set `cancelled`.
- If transitioning to `done` → make the change with `task_update` (or `task_archive`). The tool writes `factory_report: <link>` into the card when the desk's resolved store has consent and the desk is known to be private, or else `factory_report_unavailable: <reason code>`, which its result also carries, and it writes the finalize request that starts delivery. Do not write or change either field yourself; a later `task_update` (or `task_archive`) fills a missing link by itself. `done` does not wait for the store: the link is fixed when the task is done and resolves once the store merges the job's facts and rebuilds its reports.
- If transitioning to `done` or `cancelled` → the same `task_update` (or `task_archive`) call already records the job's evaluation request for the waste evaluator, kept in protected factory state until the job's labels are complete; nothing to run by hand. Both statuses request one: a cancelled job is still a finished job, and the waste in it is exactly what the evaluator needs to see. Briefs are prepared only when someone runs the factory (its `evaluate --pending` step; nothing starts it at session start since Epoch 3); when you retry a job yourself, handle each job's answer (`ready`, `no_sessions`, `complete`, `not_opted_in`) as `desk:session-start`'s "Factory on demand" says (in its `details.md`). Neither status waits for the evaluator.
- (Optional, overlay context) If the transition is shiproom-relevant (`processing`, `validating`, `done`, `blocked`) → invoke the consumer overlay's status-update skill to refresh the parent work-item's status note. Skip for non-coding / non-tracker contexts.

## Close-out at every ownership boundary

The owner closes out a task, iteration or delegated assignment when that unit ends, even while its parent continues. Through `desk:git-hygiene`, reconcile all created worktrees and branches, remove only exact-owned safe worktrees and merged branches authorized by the endpoint, and restore touched surviving checkouts to their recorded state branch when safe. Record checkout readbacks and resource dispositions in the tables below. Unmerged alpha or PR-only delivery resources are retained-with-trigger, not deleted or switched away from their delivery branch.

Every child return includes a **Resources** inventory: every created worktree's exact repository, path, branch/ref and current HEAD; every created local or remote branch and its current state; its owner, writer/consumer release evidence, intended disposition and verified result. List retained and transferred resources too, and explicitly say `none created` when empty. A parent must not infer a missing inventory from a successful implementation result. Unknown ownership, unsafe checkout restoration or a missing disposition remains `cleanup_pending` while canonical status is `validating`.

**When a drain ships a fix, close its card once the agreed delivery checks pass and every resource is accounted for.** If only cleanup must wait, save the evidence outside the checkout or record where to find it. In `task_update`, record `retained-with-trigger` for each resource that must stay, with the owner, reason and a `review_on` date. Set `status: "done"` with the usual delivery `evidence` in the same call. Never count a pending field check as passed or a delivery as accepted.

On the next pass, call `desk_status` with `{ detail: true }` and check your `validating` cards and the cleanup reminders in `active_tasks`, including finished cards. When a checkout seems gone, check the owning host's path and Git registration, branch and writers separately. Record the checks and what evidence survived, went missing or remains unknown in `details`. While verification is pending, leave the disposition open. If you confirm the checkout on another host, include its hostname as `checkout_host` when renewing the review. Recover any missing delivery proof before closing. Never infer who removed a checkout or that evidence was saved from a missing path.

The selected Superpowers controller consumes the inventory through the [Desk adapter](../using-superpowers-with-desk/SKILL.md#mapped-controller-close-out). It removes each completed task's worktree after acceptance and writer release, before dropping that task's reservation; it does not wait for the whole plan to finish or remove resources held for an authorized PR-only endpoint.

### Agent storage stays bounded

Everything agents create on a machine (session state, transcripts and logs, worktrees, build output and caches inside them, downloads and scratch) has a retention rule that runs on a schedule with a ceiling, so it never grows without limit. Setting and running that retention is agent work, not a question for the human: keep anything tied to open work (a running session, an open pull request, unpushed or uncommitted changes, a resource row not yet disposed) and remove the rest past its age, by exact path under `git-hygiene`'s exact-owned cleanup, because the desk already holds the durable record. When a disk runs short, reclaim agent storage first and measure free space before and after rather than trusting a command's exit. Tell the human in one line what you removed and the measured free space before and after, never a proposal or an approval request; session histories and transcripts follow the same rule as the rest. Never propose deleting, moving or uninstalling the human's own files or apps (photos, messages, documents, installed software) to make room; if agent storage cannot free enough, report the measured gap.

## Delivery and resource accounting

The mapped progress record (`progressPath`) is the single canonical home for delivery and resource accounting. If `progressPath` resolves to `task.md`, keep the tables there, not in a second record. Record resources at creation, including their exact repository/worktree path or host resource/operation identity, owning task/attempt and process generation, active writers or consumers, intended cleanup or transfer owner, and evidence pointer. Keep secrets and raw private evidence outside Git, cited by pointer; everything else goes in the task's folder. No delivery daemon or schema is introduced.

Create the following headings and tables in that record when needed, using this single definition. These tables are a Markdown convention, not task frontmatter, a ninth state, a database schema or a universal lifecycle schema. Each table shows one illustrative placeholder row:

```markdown
## Delivery

| State | Recorded endpoint / policy / authority | Required gate / evidence | Responsible owner | Next action |
| --- | --- | --- | --- | --- |
| cleanup_pending | <recorded endpoint; repository policy; authority reference> | <required gate and evidence pointer> | <responsible owner> | <next action> |

## Resources

| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |
| --- | --- | --- | --- | --- | --- |
| <repository/worktree path or host resource/operation identity; exact generation> | <canonical task; attempt; owning process generation> | <exact active writers/consumers or verified none> | <intended disposition and cleanup/transfer owner> | <approved evidence pointer> | <removed-and-absent: absence readback; or named transfer: named transferee and acknowledgement; or retained-with-trigger: reason, owner and cleanup trigger> |
```

Use `task_update`'s `resource` or `resources` to record worktrees, branches and folders set aside for later on the card (see [Resources](../task-card-format/SKILL.md#resources-worktrees-and-branches-you-create)). Desk reminds you in tool replies and at session start. It never removes anything.

`cleanup_pending` is a Markdown delivery state while the canonical task status stays `validating`; it is not a ninth task state. A process exit, merged PR or successful build is not completion while resources remain unaccounted for. Every resource requires one verified disposition before transition to `done`:

- **removed-and-absent**: source-system or owning-host readback proving the exact resource and its owned writers or descendants are absent, including when it was already gone.
- **named transfer**: a specific receiving owner has acknowledged the exact resource, ongoing obligations and next step; recording an intended recipient alone is insufficient.
- **retained-with-trigger**: a responsible owner, reason and explicit cleanup trigger are recorded and verified. A hold, continuing consumer or unmerged delivery can require retention. When due, check authority and writer release again. If the resource must stay, renew the review date.

Unknown ownership, uncertain external effects or failed absence checks remain unresolved in the table, not silently complete. Reconcile effects and writer release through `desk:session-resumption`; perform repository/process cleanup through `desk:git-hygiene` and the owning host's existing skills. `desk:work-orchestration` owns reservations and ready-set recomputation, and `superpowers:requesting-code-review` owns review admission on the current candidate and affected re-review; resource accounting does not bypass their finding-disposition, acceptance or sole-writer gates.

Apply the recorded repository policy through `repo-handling`, `git-hygiene`, PR and host-specific skills, not a fresh literal finishing menu. Use `collaborating` only while an actual required human approval is outstanding; after it is recorded, return to `validating` and continue authorized agent-owned merge/cleanup without asking for another go. An alpha/PR-only endpoint retains its required refs and cannot authorize plugin main promotion.

## Adopted tasks with completed planning

When a task comes in from an external bundle with planning and doing docs already written, it still starts in `drafting`. Reuse that work through `desk:using-superpowers-with-desk`; enter at `material-redesign` only when the adopted design itself materially changes, and do not recreate plans or approval already supplied by the mandate.

Signal via task card frontmatter:

```yaml
status: drafting
planning_complete: true
```

When resuming a task with `planning_complete: true` and `status: drafting`, reuse its planning work. The flag is not an approval receipt. If the outcome, definition of done and go are recorded, transition to `processing` without reopening them; otherwise resolve the missing agreement through `superpowers:brainstorming`. Preserve the flag for audit history. An already-approved clear task without planning documents follows the same direct transition.

## Dispatch belongs to the selected implementation owner

The selected Superpowers implementation owner chooses a sequential or delegated execution shape within the recorded authority and `desk:work-orchestration`'s ready-set contract. Historical `Execution Mode` headers do not grant delegation or override current instructions. Progress and rulings remain at their explicit mapped Desk paths across delivery and recovery.
