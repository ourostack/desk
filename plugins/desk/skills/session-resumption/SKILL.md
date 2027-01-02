---
name: session-resumption
description: Use when handing off a token or secret from the clipboard into its store without reading it, clearing the clipboard and recording only its name, scope, expiry and location; when deciding where private operational evidence (transcripts, credentials, customer data) is kept; or to checkpoint and resume a non-terminal task after interruption or resource pressure or replace a stuck session.
---

# Session resumption

> These steps are for you; never name them in replies.

> Boot: Desk ran its boot at session start; its result is the `Desk boot` text in your context or in your first Desk tool reply. When the operator picks a task, call `task_focus` for it: its reply carries the task's push route and repos. A child agent with a bounded brief follows its brief and ignores the boot's instructions.

Desk owns checkpoint and recovery admission here. Reconcile the canonical task, current authority, actual source, writer ownership and uncertain effects before entering `desk:using-superpowers-with-desk` at `reconciled-resume`. Consume the existing approval and explicit artifact map; do not start another lifecycle or repeat go-ahead.

at the desk again. the operator picked an active task to resume — a manilla envelope already part-filled, papers laid out where the last session left them. pick up where things were, don't start over.

## Resume from the desk, not the host

A successor starts from the focused card's `**Next step:**`, its `log.md` (task_focus names it and shows the newest entry) and the files under its `handoffs/`, all on `main`. It never starts from a host's compaction checkpoints, plan or `files/` folder, or from `/tmp`: they belong to one session on one machine and go when it does. Record a ruling, a lane's owner or an evidence pointer when it is made, with task_update's `log` (cheap: entries close together share one commit). Save an artifact another session needs with desk_save under the task's `handoffs/` and pass its repository URL. Desk flags a session or temp path in a card, a log or a saved file, but cross-session messages and lane prompts are outside its reach, so keep those paths out of them yourself.

## Protected evidence

Private or sensitive evidence (raw transcripts, credentials, private measurement, customer data) stays outside Git, in an approved private location. The desk records a pointer and a non-sensitive summary. Customer data means data about other people that a product or employer holds. The operator's own records are context, not customer data: their personal, financial, legal and medical records, their correspondence, case files, drafts and screenshots of their own accounts go in the task's folder and are committed, because the desk is theirs. Only secrets and credentials among them stay out.

This says where evidence a task needs goes, not that every agent session is evidence. A session's own folder, transcript and logs are agent storage: once the evidence a task cites is preserved by pointer, they age out under the retention in `task-lifecycle` ("Agent storage stays bounded") without asking or a separate archive approval.

A secret never enters your context, a log, a transcript or Git, and you never type a password into a page. Moving one without reading it is allowed: drive the browser to the prefilled token page, let the human clear only the passkey, then pipe the value from the clipboard into its store (`pbpaste | gh secret set NAME --body-file -`) and clear the clipboard. Record only its name, scope, expiry and location.

Every secret an agent of Ari's holds also goes in the shared Bitwarden organization "Ari + agents", collection `agents`, as soon as the agent has it and without asking, so no single machine holds the only copy. Asking first is the mistake: Ari settled it on 2026-12-22 ("you don't need to ask :) whole point of bitwarden is we can put anything!"). Pipe it in unread, read it back in a new process by comparing hashes, and tell him afterwards only its name and where it is. When a secret changes, update every copy. One exception: when a secret's owner limited who may read it, check who can read the collection before you store or update it there. If anyone else can, leave the secret sealed where it is, copy it nowhere, don't change access yourself, and tell the owner who the extra reader is. Another operator's agents use the shared vault their operator named, with the same exception.

Everything else (briefs, reports, reviews, plans, small logs, checkpoints) goes in the task's folder in the desk and is committed to `main`. No host memory, plan or task store is a substitute, and neither is a harness's home folder such as `~/.copilot`: it belongs to one machine, unsynced and unshared, so never write instructions, lessons, preferences or context there. Settings there are generated from the desk; when a rule does not load, fix where it loads from.

## Checkpoint before handoff

Keep the same work-item identity, canonical task and factory job identity; the job ID is derived from the canonical task, so a replacement session's facts count toward the same job. Consume the mapped `progressPath` and `rulingsPath` from the recorded artifact map: explicit provider progress is authoritative, not a universal `doing.md`. The existing mapper's `--progress-path` selects that task-local record; only when omitted does it select the existing `doing.md`, then `task.md`. Rulings stay derived from the same progress record, never a second store. Preserve the map's task/person scope, including resolved symlinks, and its design/plan and private evidence pointers. Reuse the recorded step/attempt for reading; allocate a new attempt for new output and preserve all earlier attempts and findings. Do not rename legacy files, invent progress paths or create a competing `.superpowers/sdd` tree.

A checkpoint is a resumable state of the existing work, not another task, progress database or approval round. Keep summaries and references in the mapped progress record (which may be the task card). A desk checkpoint is a commit on `main`; only private payloads go to the private location:

- Current outcome, explicit authority, delivery endpoint, next concrete action, outstanding findings and responsible owner.
- The exact repository roots and revisions, branch and remote publication state; distinguish current source from the source each retained result actually exercised.
- Task-owned uncommitted changes and untracked files, plus local-only commits. In a code repository, commit and push the work to its own branch; that is the checkpoint. If it truly cannot be pushed, preserve it outside Git. Never put code patches, bundles or binaries in the desk. In a desk, commit your own paths to `main`. Do not sweep unrelated work, ignored credentials or private stores into a source archive.
- Evidence locations, hashes and read-back of the preserved payload, including bundle prerequisites. Publish a ready checkpoint only after its referenced files are complete and readable; a missing or partially written archive cannot count as saved work.
- Pending external side effects, their existing request or operation identities, what was observed, and what remains uncertain. Preserve failed and interrupted attempts; never infer success from a submitted request.
- The actual host/process generation, remaining delegated writers and the host-owned recovery entry point, with its availability limits. Keep delivery and exact owned resources/dispositions in the mapped progress record under `## Delivery` and `## Resources`, using the single [task-lifecycle table definition](../task-lifecycle/SKILL.md#delivery-and-resource-accounting).

A handoff manifest in the task's folder binds these references to one checkpoint generation: canonical task/iteration and factory job identity, explicit mapped artifacts, exact source and unfinished-file hashes, step/attempt history, findings, active writers, unresolved operations and the next expected step with its responsible owner. Accounting is automatic: the factory captures each session when it ends. Factory contribution that is off or unavailable remains explicitly unavailable, never a fabricated identity or new collection consent. It is an admission artifact for the existing records, not a second task database. Check storage before capture, persist and read back every referenced payload, then atomically publish the complete generation as ready using a staging file and rename. Retain the previous complete generation; a torn successor cannot replace it.

Determine freshness by reconciling current authority, actual source/publication and writer ownership against that generation, not by a recent timestamp alone. Before using a previous complete generation, preserve and reconcile intervening committed and unfinished source. Missing or corrupt latest evidence is never permission to overwrite newer work or silently treat a partial snapshot as ready.

If a torn or incomplete latest checkpoint exists, use the previous complete generation only after preserving current source and reconciling authority: preserve newer committed and uncommitted source bytes, including untracked files, before any recovery action; never reset to a snapshot or silently replay. A readable old generation alone does not establish readiness. If newer bytes or the required payload cannot be preserved and reconciled, admission remains non-ready.

Private payloads follow "Protected evidence" above. A same-host copy is not an off-host backup; state which durability boundary was actually achieved. Do not delete the originals merely because an archive exists.

## Continue a stalled PR from another machine

If the old machine is unreachable and you have independent authority, continue clearly stalled work in a separate checkout on another machine. Leave the old process and worktree alone. You can continue the task without proof that the remote writer stopped, a handoff manifest or a shared lock.

1. Check the current task card, PR and pushed branch. Look for an unfinished step and evidence of interruption, such as a failed job with no retry scheduled. Quiet or lost contact alone does not establish a stall. A failed read leaves the state unknown. Do not take over from an active owner or resume through a person's pause, or a wait for a check or a person.
2. Fetch the PR branch and take the next authorized step from its pushed tip. Report work that existed only on the lost machine as missing. Pause only steps that need it.
3. Test and, when authorized, push normally to the same branch. If Git rejects a non-fast-forward push, fetch, integrate the newer work with yours, retest and push normally. Never force-push, even with a lease.
4. Before merging, releasing or sending a message, check the destination for that action. Proceed only if you confirm it hasn't happened.

## Fresh-process recovery

Before replacing a writer on the same host or reusing a worktree, read the current task and ready checkpoint generation. Revalidate the recorded authority, source, result and publication claims against current state. A cached session label or PID alone is not ownership: the host must establish the exact prior process generation and its owned descendants, including delegated agents, MCP/command children and keep-awake processes, and confirm that the entire writer tree is released. A root PID's exit is not writer release: a surviving delegated writer leaves the replacement non-ready, with no second writer on that worktree. An unobservable remote writer is not a released writer: never reuse its worktree. Host cleanup uses exact resource ownership and absence evidence through `desk:git-hygiene`, never process-name patterns.

Start a fresh process with a bounded handoff from the canonical record; do not replay the exhausted transcript or restore its entire conversation as a substitute for state reconciliation. Keep the work item, commitments and accounting continuous while allowing a new runtime/session identity. Read a specific retained transcript segment only when a missing fact requires it, bounded by the relevant owner and event range.

Inspect actual committed and unfinished source without overwriting it, then reconcile pending external side effects using source-system readback bound to the recorded operation identity or the destination's existing idempotency mechanism before retrying. Classify each effect as confirmed applied, confirmed absent or unknown; unknown outcomes remain unresolved, never inferred absent from a timeout. Retry only with confirmed absence and a safe authorized retry, or the destination's verified duplicate-suppression semantics; never blind replay or transcript replay. An uncertain delivery is not permission to resend, and unresolved conflicting effects leave that workload non-ready. Refresh a stale checkpoint from reachable source and evidence before admission. Treat missing, corrupt, stale or foreign-owned recovery evidence, invalid process identity, active writers and insufficient storage as explicit non-ready states rather than success-shaped fallbacks.

Process monitoring and restart belong outside the worker process to the owning host. Use its maintained launch/recovery capability without changing authentication, source selection, permissions or default profiles. An in-session reminder, restored terminal label, live MCP server or successful process launch does not prove the worker resumed. If the required host capability is unavailable, report that specific gap and continue independent safe work rather than inventing a scheduler or claiming unattended recovery.

## Replace a stuck session like for like

When a session can't continue (its replies keep failing, it was set up wrong, or the operator asks for a new one) and you start a session to take over its work, the new session is the old one again, not a smaller helper:

- **Same place in the tree.** A replaced top-level session stays top-level: create it detached, never as your own child. Only a replaced child is created under its old coordinator.
- **Same model, context tier and reasoning effort.** Read what the old session actually ran on (the host's usage records for that session) and pass each one explicitly. Never let the new session inherit your own model, and never move it to a cheaper model or a smaller context.
- **Same workspace and mode.** Use the old session's workspace type (branch or worktree, same repository and checkout) and its mode.
- **One session for one session.** Two sessions that need replacing get two replacements, unless the operator asks to merge them.
- **It takes over completely.** Its kickoff names the session it replaces and every session that reported to it, tells each of them where to report now, and has any stopgap that ran in between log its state to the task and stand down.

Then watch the replacement like any other session. Ari, 2026-11-28 22:37 ET, after a stuck Opus lead was replaced by a Sonnet child in a worktree: "when replacing a session, you MUST actually replace it".

## Bounded execution and recovery

Verified resource exhaustion is not a phantom limit. A process handoff continues the existing mandate; it is not permission to return control, shrink the outcome or keep an exhausted runtime alive. At a safe integration boundary, or when the host reports persistent memory pressure with failed compaction, preserve source and unfinished work here and use the authorized host's fresh-process recovery path; the project and its work-item identity outlive the process.

Checkpoint at completed integration and delegation boundaries and before an unattended batch. Keep one implementation writer per worktree, close completed assignments, and return bounded findings plus artifact pointers rather than repeatedly copying whole histories or command output. The approved outcome continues across process handovers; no new go or lifecycle is created.

Treat a host-observed persistent memory-pressure signal followed by compaction failure as a handover condition: stop starting new work, preserve the current recoverable source/evidence and use the authorized host recovery path. Do not keep retrying failed emergency compaction indefinitely. Context-token usage is not JavaScript heap usage, and more physical memory does not establish a healthy process.

The guard and restart capability must live outside the worker process. Desk owns checkpoint and recovery admission; the host owns process generations, descendant cleanup and the actual launch. A replacement must consume the current Desk record, establish sole-writer ownership, reconcile uncertain side effects and keep the original work identity. T16 owns host lifecycle implementation; this policy does not implement a watchdog or restart service. Do not put a second scheduler, task ledger or implementation loop into this skill or the tiny entry adapter.

The host protocol declares armed and disarmed intent, finite pressure-persistence/checkpoint/handover/acknowledgement limits, and a persisted ceiling on consecutive recoveries without verified durable progress. A launch, heartbeat or self-reported success cannot reset that counter. Explicitly disarm before an intentional stop, pause or completion; recovery must not resurrect stopped work. For non-ready recovery, do not launch or continue the protected workload, report the exact reason and never substitute reduced-capability execution. Independent safe work can continue under the original mandate.

Record the actual fresh-history executable/argv, admitted source/profile and identity in the host receipt without copying credentials or changing permissions. Require a work-item-bound acknowledgement and read-back of the next expected work step before declaring recovery successful; starting a process or delivering a prompt is not that acknowledgement.

Before claiming unattended recovery, exercise two consecutive actual interruption and recovery cycles on the declared consuming host. Confirm preserved partial work and original identity, no competing writers or duplicate external effects, resumed work through the selected source, and ordinary rollback. Retain both attempts and their source/host boundaries. Source instructions, a synthetic process fixture or a successful launch alone are not that proof.

The two cycles include graceful handover and abrupt mid-batch interruption, with actual uncommitted source and an externally visible operation whose response is uncertain. Record the operation identity or idempotency key before issue; use destination read-back instead of blind replay. Prove refusal of a surviving delegated writer, intentional-stop/disarm behavior, the exhausted recovery budget and an incomplete latest checkpoint. Each replacement must perform the next expected work step; two idle restarts cannot satisfy the requirement.

## Read the task card

```
$DESK/<track>/<task>/task.md
```

note: `status`, `planning_complete` (if set), `repos[]`, any `collaborating`/`blocked` reason fields. the card is the memory of what was happening; read it before reaching for anything else. Then the main agent calls `task_focus` for this task, unless `session-start` already did.

## Check the repo workspaces

For each `mode: local` repo, inspect `git status`, the current branch, local-only commits and the recorded publication ref through `git-hygiene`. Compare with the mapped progress record and protected checkpoint, not an assumed `doing.md` or upstream branch. A missing upstream is not proof of publication. Preserve and reconcile any unexpected source or ownership before resuming.

A repo that is not on this machine (a `mode: remote` repo, or a recorded clone missing at its path) is handled by the instruction the boot output gives for it: follow that, and run no clone procedure of your own. `repo-handling` has the flow once boot says to clone.

## Reconcile required capabilities when an MCP is not loaded

If the resumption target's mapped progress record or referenced active iteration doc declares `required_mcps:` in frontmatter, reconcile every entry against the capability the work needs. Consume all applicable declarations; an explicit progress path does not erase the iteration's requirements. A transport key is not itself the task's purpose.

`required_mcps:` is a list of MCP keys matching aliased entries in the workspace's runtime MCP config — either under `[mcps.builtins.<alias>]` (runtime-proxied builtins) or `[mcps.servers.<alias>]` (external stdio MCPs). both namespaces are valid sources; the key just needs to be loaded at runtime. example frontmatter snippet:

```yaml
required_mcps:
  - analytics-store
```

**check**: for each entry in `required_mcps`, consult the runtime's loaded-MCP registry to confirm the key is currently loaded — engine-specific. (implementations may probe the harness's own loaded-MCP listing, an introspection MCP, or a tool-name-prefix scan; encode the principle, not the API.)

**Missing transport:** report the missing key and the actual capability affected, without guessing a cause from absence alone. Determine whether an already-authorized, trusted alternative provides the same needed data or action with the required identity, scope and effect visibility. If so, resume the same task and record the alternative and its limitations in the mapped progress record; do not claim the MCP loaded or the helper repaired.

If no permitted path provides a required capability, hold only the dependent work and name the exact gap and attempted recovery. Continue independent safe work. A required host-recovery or sole-writer condition above cannot be replaced by a convenient transport. Never bypass actual authentication or access denials, source-trust checks, protected mutations or conflicting writers. A missing MCP is fixed in its own lane (`desk-problem` step 3), not in this task.

if the iteration doc has no `required_mcps:` field, there is nothing to check here — go on and re-enter the phase.

## Re-enter the right phase

Only after sole writer ownership of your checkout (including writer release on the same host or worktree), source and effect reconciliation, current authority and required capabilities are established, invoke the adapter once at `reconciled-resume` for an authorized active task. Pass the same mapped progress/rulings and next expected step; do not invoke it again at each state row. A paused, blocked or human-gated task does not enter until its specific gate is satisfied. Resume scheduling through `desk:work-orchestration` and review through `superpowers:requesting-code-review`, consuming their existing ready-set, current-candidate, finding-disposition and affected re-review contract without resetting attempts or opening another fix loop.

| Status | Resume action |
|--------|---------------|
| `drafting` (default) | Read the existing alignment receipt and mapped plan/progress. Use `work-orchestration` and transition clear work directly to `processing` only with an agreed definition of done and explicit go-ahead; otherwise resume alignment, not implementation. |
| `drafting` + `planning_complete: true` | Reuse the plan and recorded go; the flag alone is not approval. Transition to `processing` when authorized and retain the flag for history. |
| `processing` | Resume the selected Superpowers execution skill from the task, branch and mapped progress/rulings. |
| `validating` | Resume verification and recorded delivery/resource obligations through `task-lifecycle` and `git-hygiene`; Markdown `cleanup_pending` stays canonically `validating`. Do not turn an alpha endpoint into a main merge. |
| `collaborating` | [Check the wait yourself](#check-a-wait-yourself) first. If it is satisfied, correct the card and resume the recorded phase without another go; otherwise show only the missing input and wait. |
| `paused` | Ask the operator whether they want to resume (go back to the pre-pause state) or update the status. |
| `blocked` | Check whether it's resolved, as for `collaborating`. If it is, correct the card and go back to the pre-block state. If not, say what still blocks it and since when; ask only for what only they can give. |

full transition rules and state machine live in the `task-lifecycle` skill.

A task found at `done` is delivered, and it may still be waiting for the operator's answer. Do not treat it as accepted. If its `signoff` is `delivered_unsigned`, look for their own words, written after the delivery, that clearly accept or refuse it, and record that; an agent's note, thanks or silence is not an answer. Without one, raise it once as three lines (what was asked, what was delivered with its proof, accept or send back?) and record the answer with `task_signoff` in a later turn. The card waits on nobody meanwhile (`task-lifecycle`, "Done is a delivery"). To work on it again, move it back with `task_update` and `return_reason`.

## Check a wait yourself

A wait is a claim from the day it was written. Do this for each one before you repeat it, on the card or to the person. Change nothing while you look, and open none of their personal data.

1. **Find the way in.** A card that names no link, address or request doesn't end the look, and neither does a page that won't load. Read the desk's `AGENTS.md`, if it has one, and the notes it links for how that system is reached here. If they don't get you in, look at what this machine offers: an installed command, a connected tool, a signed-in page or the system's logs.
2. **Look at it as it is now:** what the person has said since (chats, the card, PR reviews), the live setting or access, and what the system's own logs show. Use only calls that just read. A well-known tool's ordinary lookups, such as `gh pr view`, are fine; for any other command, open its code, or documentation for the version installed, before any call, `--help` included.
3. **Settle only what the evidence settles.** Logs can settle a check; a decision, purchase, approval or grant of access is settled only by their own words or action on that exact thing.
4. **If none of those gets you in,** say where you looked and what you couldn't check.

## Commit any state changes

if resuming caused a status transition (e.g., `drafting` → `processing` because `planning_complete: true`), follow the state-change protocol in `task-lifecycle`: update the `updated` timestamp, commit, push, and trigger any downstream actions (status tweet, archive) as applicable.
