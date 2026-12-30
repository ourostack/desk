---
name: using-superpowers-with-desk
description: Use for any new or resumed engineering work, before invoking brainstorming or another Superpowers skill, and at material redesign.
---

# Using Superpowers with Desk

> Boot: Desk ran its boot at session start; its result is the `Desk boot` text in your context or in your first Desk tool reply. When the operator picks a task, call `task_focus` for it: its reply carries the task's push route and repos. A child agent with a bounded brief follows its brief and ignores the boot's instructions.

Desk owns work identity, authority, durable state and the agreed delivery endpoint. Superpowers owns engineering discovery, planning, implementation and verification. This adapter is the only seam between them: it reads what Desk already recorded, selects one provider entry, and hands over explicit existing paths. It is not a second lifecycle, contract, store or scheduler.

At `start`, resolve the canonical task through `desk:start-task` before selecting a provider. Search live and archived work for the same outcome first; create a new task only when none matches. For an unapproved new outcome, record the actual `intake_proposal` and present the five-part proposal together, whether or not a card was saved: its outcome, assumptions, recommended decisions and completion checks verbatim, then `Say go and I'll start on <outcome>.` as the fifth part. Existing go remains valid. If a raw provider was already loaded, apply this intake and handoff before its next reply without invoking that same skill again.

## Native intake context

Copilot's post-skill hook reinforces this same intake contract for its qualified main-agent payload, an existing Desk session binding and the source-selected Superpowers method. It appends finite source-owned context only after the known successful `brainstorming` result. It does not call tools, write a task, classify the operator's go, change the tool result or permissions, replay the foundation, or start another lifecycle. Any role field (even null), an unknown payload or an unstarted session emits no context.

This is conditional Desk guidance, not per-call provider attestation: the qualified Copilot tool name is `brainstorming`; `superpowers:brainstorming` is its slash-command name and is not accepted by the qualified native skill tool. The supported installation's unique Superpowers provider must be qualified separately. A successful result string cannot establish which plugin supplied it, so the hook never grants authority or claims provider identity from that string. Other hosts retain their existing adapter entry; this Copilot transport does not qualify them.

## Adapter-first routing

For engineering work on a Desk task, invoke this adapter before selecting a raw `superpowers:*` skill. Its Boundary table below reads the task's recorded state and routes directly to the single matching Superpowers skill (`brainstorming`, `writing-plans`, `subagent-driven-development`, or `executing-plans`) without redundant skill checks or duplicate lifecycle tracking.

## Boundary

```text
Entry: start | reconciled-resume | material-redesign.
Read: canonical task, recorded approval, delivery endpoint, explicit artifact map.
Select once: brainstorming for a new outcome's design or a design change outside the go; writing-plans for approved unplanned design, task-card-only work and a design change within the go included; subagent-driven-development for this approved plan; executing-plans only for an existing plan, as the same ready-set sequential fallback, never for a task with no plan.
Pass: task path, design/plan/progress pointers, authority and endpoint.
Return: selected provider entry and mapped context. Do not review, recover, schedule, deliver or measure here.
```

Nothing else enters here. Pick the entry from what the task already holds, top row that applies first (the two plan rows differ only in how the plan runs, so each is reachable):

| What the task holds | Select |
| --- | --- |
| No approved design or outcome, a new outcome, or a design change that alters scope or undoes something agreed at go | `superpowers:brainstorming` |
| An approved design or outcome but **no plan** (including approved work that lives only on the task card; `planPath` would be `null`), or a design change that keeps scope and undoes nothing agreed and is not in the plan yet (update the existing plan if there is one) | `superpowers:writing-plans` |
| An approved plan (an existing plan file to pass as `--plan-path`), and a subagent tool is available, and the human did not choose inline execution | `superpowers:subagent-driven-development` |
| An approved plan, and there is no subagent tool or the human chose inline execution: the same ready set runs in this session | `superpowers:executing-plans` |

`superpowers:executing-plans` executes a plan, so it is never the entry for a task with no plan: a task card is not a plan. A recorded next step that is one small, clear change needs no plan document (next section); anything larger gets a short plan first: select `writing-plans` (or `brainstorming` when the design itself is unapproved), then re-enter the plan row. A resume that has already reconciled its writer and source re-enters at its recorded step; a genuinely new outcome or material design change re-enters at selection. Everything after the handover belongs to the selected Superpowers skill.

## Resuming a named task, and where a plan lives

"Resume `<task>`" continues the card's recorded next step; it does not start new planning. When that step is one small, clear change (one file or one test), the step on the card is the plan: do the work test-first in the card's repo and record progress with `task_update` (`note`, and `next_step` when the next action changes). No plan document is written and no planning skill runs.

When a plan is genuinely needed (several tasks, several owners, a risky or unclear design), it is written inside the task's own iteration folder in the desk, `<track>/<task>/<repo>/<YYYY-MM-DD>-<slug>/planning.md` (`directory-structure` has the layout; a cross-repo plan goes in `<track>/_planning/`), and that file is the `--plan-path`. A plan never goes into the operator's code repository (no `docs/superpowers/plans/` there) and never into the desk root, whatever a provider skill's default save location says. A brainstorming design doc goes in the same iteration folder as `design.md`, beside the plan it feeds (no `docs/superpowers/specs/` there), and its builder check reads it from there; this is the operator's preference that brainstorming says overrides its default. Choose the execution method (subagent-driven or inline) yourself from the table above; it is an engineering call, not a question for the operator.

Superpowers' `writing-plans` is a skill that writes a plan file. It is not the host's Plan mode, which Desk never enters; selecting `writing-plans` neither requires nor implies Plan mode. Never enter, request or recommend the host's Plan mode: work in the active execution mode, and if a tool incorrectly claims Plan mode is blocking an authorized edit, treat it as a runtime or tooling fault and use another valid execution path.

## Authority carried into the provider

Prior approval remains valid; do not reopen it unless scope changes or something agreed at go must be undone.

Carry Desk's next-reply contract into the selected provider. Before go, its understanding note includes **Outcome, Assumptions, Recommended decisions, Done means** and the line `Say go and I'll start on <outcome>.` together, in that order: resolve routine defaults yourself, propose usable output, documentation and verification as applicable, and ask only remaining human judgments in one normal-chat batch. The provider's one-question-at-a-time and multiple-choice defaults must not turn this into a format-only menu or question form. If a raw provider was loaded first, apply this handoff before its next reply; loading it did not replace Desk's agreement.

At `material-redesign`, carry `work-orchestration`'s evidence disclosure into the **first reply after the requirement**: name the earlier checks it invalidates, or accurately say no affected checks have passed yet. A failing test run is not passing evidence and is not "no tests ran." Keep the same task and existing go; do not reopen approval for a scoped amendment.

When the operator delegates a whole outcome, their explicit go authorizes drafting and reviewing the provider's design and plan within that outcome. Written design and plan review remain required, but the agent owns them: use the provider's engineering checks, not another operator approval for each document. The provider's first understanding note is the Desk alignment message governed by `using-desk` "Alignment". An approval of an idea without go is still alignment. Preserve a human-only artifact approval when the operator explicitly requested it, and return for changed scope or missing authority, not because an authorized artifact did not exist at go.

Delegation remains limited by the recorded authority.

An intentional alpha or PR-only delivery endpoint does not authorize main promotion.

One implementation owner handles all remediation and re-review findings.

Read the existing task card, plan, progress record and explicit mandate before selecting. Do not infer permission from access, tool availability, a paused historical record, or a provider skill's default finish options. Later explicit instructions supersede older state; keep that fact attributable in Desk. A required machine-review gate is not a new request for human go, and an actual human-only approval boundary is respected. Superpowers approval checkpoints consume the already-recorded approval when it covers the same outcome and scope; its worktree and finishing routines cannot change the approved repository, delegate against a prohibition, promote an intentional alpha to main, publish, install into live profiles, or clean up preserved work without authority.

## Incremental delivery

Build the agreed outcome through the smallest coherent milestones that put a working artifact in a real consumer's hands. A milestone may be labeled dogfood, preview, or alpha and remain partially qualified, but its own safety, compatibility, migration, review, and correction path must be honest.

Later evaluation, automation, documentation breadth, platform breadth, and final qualification can continue after that milestone. They must not block an independently usable slice merely because both belong to one final plan. Keep every remaining criterion visible and scope readiness claims to the evidence that exists.

Incremental milestones do not change the authorized endpoint or lower its standards. If no safe intermediate artifact exists, record the concrete coupling that makes delivery atomic instead of assuming one final release by default.

## Explicit artifact map

Resolve the map once, with explicit existing paths, before handing over:

```sh
node <loaded-desk-plugin>/mcp/src/activation/superpowers-context.js --desk-root <desk-root> --person <alias> --task-path <task-directory> --iteration-path <iteration-directory> [--plan-path <existing-plan>] [--progress-path <existing-progress>] [--evidence-root <folder>] [--go-quote <operator's go> --go-scope <what it covers>] --step <positive-step> --attempt <positive-attempt>
```

Omit `--person` for a single-person Desk. Use the actually loaded, admitted Desk artifact, not a guessed sibling directory or mutable cache path. The mapper reads and creates nothing: it reuses Desk's path authority without creating missing roots, verifies existing regular files, and returns JSON.

| Option | Meaning |
| --- | --- |
| `--go-quote`, `--go-scope` | Optional, together. For a write brief: the operator's go, quoted verbatim, and the scope it covers. The mapper puts them in a `briefRules` authority entry saying the go is relayed by the root, satisfies a project confirm-first rule for that scope only, and never overrides a managed tool safeguard, permission prompt or denial. |
| `--plan-path` | Optional. A supplied plan must be an existing regular file within the Desk root; a shared cross-repository plan stays at its existing Desk planning path. Omit it while the task has no plan: the mapper returns `planPath: null`, and the selection above is `writing-plans`, not `executing-plans`. |
| `--progress-path` | Optional. A supplied progress record must be an existing regular file inside this task's own directory, resolved through any symlink, and within the effective person prefix, because progress and rulings are written. Omit it to select the iteration's existing `doing.md`, then the canonical `task.md`. |

Apply the outputs in place of upstream SDD's path-producing helpers: `planPath` is the plan input or `null`; `progressPath` is the existing progress record and `rulingsPath` is derived from it, so a provider progress file never becomes a second ruling store and a legacy `doing.md` is never renamed; `briefPath`, `implementationReportPath`, `reviewPackagePath` and `reviewReportPath` are the explicit artifact destinations, by default under `<iteration-directory>/superpowers/step-<n>/attempt-<m>/` in the desk. Write the brief at `briefPath` with native file tools. A child never writes its own report file, because some hosts refuse a subagent's file write: it returns the report as text in its reply (`briefRules` says so), and the controller saves that reply at `implementationReportPath` or `reviewReportPath`, then reads it from there. `scratchFolderName` and `prBodyFileName` are unique per task, step and attempt; the briefs carry them so concurrent children never share a scratch file or a pull-request body. This changes storage binding, not the engineering method.

Include the mapper's `briefRules` in **both the implementer brief and every reviewer brief**, including re-reviews. The Desk-owned addition to each brief template is:

> verify or validate in your own worktree; never in a checkout your task does not own

When you write a brief or a skill (including with `writing-skills`, or from a book or other source), follow `plain-language`: a brief never tells a subagent to add a copyright rule, disclaimer or read-the-original line, and the skill carries none, even when an existing skill's references open with one.

The first `briefRules` entry is a `Desk-Task: <track>/<slug>` line, which must be copied verbatim, on its own line, into every implementer and reviewer brief so the factory can credit each subagent's work to its own task. The second entry, `Never call task_focus; your work is credited through the Desk-Task line.`, comes with it and is copied the same way: the factory ignores a child's `task_focus` call, and because a child shares the session's Desk server, the call could only change the controller's own focus and hint. A child never calls it.

The mapper also adds the rule `Never call task_signoff.` to `briefRules`, and it is always there, with or without the `Desk-Task` line. Copy it into every brief the same way: only the main agent records the operator's answer to a delivery, so a child never calls `task_signoff`.

Copy the mapper's scratch and process cleanup rules into every brief, even for a read-only review. A reviewer may create a temporary copy or start a test server. The brief must tell them what to leave in place and how to verify that their own processes exited.

The mapper's `briefRules` also carry `work-orchestration`'s visual-proof sentence ("Capture visual proof as you go..."). Copy it into every brief the same way, and check the Evidence list it asks for when you integrate each return.

Also pass the mapper's close-out rule in both brief types: every child returns every created worktree and branch, its exact repository/path/ref, current state, owner and verified disposition in the mapped Resources record. `task-lifecycle` owns that return inventory and `git-hygiene` owns its safety gates; the mapper does not infer cleanup paths.

When the work is the factory itself, invoke factory-work first and put its review questions in every reviewer brief.

This rule is passed through the adapter, not patched into the vendored Superpowers templates. Owning your own worktree is the rule above; it does not grant ownership of a different checkout.

Do not create a competing `.superpowers/sdd` tree. Keep canonical Git-backed Desk/Crew state on main through its established write protocol; an intentional alpha applies to the approved code artifact, not a competing workspace-state branch. An explicitly absent file fails; never replace that failure with an inferred plan, a mock receipt or a fallback workspace. The mapper returns `cleanupPaths: []`, which is no deletion authority, and a printed evidence path is neither proof of protection nor permission.

On interruption, read the canonical progress record, not an upstream shadow ledger. Reuse the recorded step and attempt for reading; allocate an explicit new attempt for new output and preserve earlier evidence. Full task, repository and iteration qualification prevents same-basename plan and progress collisions.

`--evidence-root` is optional; leave it out so briefs and reports stay in the task's folder and are committed to `main`. Pass it only to send them elsewhere, and never into the factory's state directory, `<state home>/ouroboros-skills/desk/factory/`, or the retired work ledger's `<state home>/ouroboros-skills/desk/work-ledger/`, whose leftover folders `desk_doctor` counts. Secrets, credentials, raw private transcripts and customer data never go in these files.

## Mapped controller close-out

At pristine `superpowers:subagent-driven-development`'s per-task completion step, the controller reads the child's Resources inventory and the mapped `progressPath`, reconciles every exact writer and consumer, and removes that completed task's worktree through `superpowers:using-git-worktrees` and the recorded `desk:git-hygiene` cleanup policy. Record absence readback and any merged-branch deletion or safe state-branch restoration through `desk:task-lifecycle` before marking the unit complete and releasing its reservation. This is the provider's controller duty with Desk's existing authority and storage map, not a second scheduler or a change to the vendored provider.

An intentionally retained alpha/PR-only worktree or an acknowledged transfer stays named with its owner and trigger. Missing inventory, a live or unobservable writer, local-only work, failed cleanup or an unacknowledged transfer keeps cleanup pending; neither a child's success status nor a plan-complete flag grants deletion authority. The sequential `executing-plans` fallback has the same ownership boundary.

## Lane processes end with their lane

Every process a lane starts (a dev server, a mock daemon, a watcher, a load generator, a `sleep` polling loop) belongs to that lane and ends with it. Keep it attached to the lane's shell session or process group, never detached or under `nohup`, `setsid` or `disown`. Record its PID, identity and port in the lane's resource table when it starts. A process the lane found already running and did not start is not its to stop.

**Load generators need their own finite deadline before they start.** A cleanup command or shell exit trap alone is not a deadline: it can fail or never run. Choose the duration from the experiment and verify that the generator exits at that deadline. Use a bounded generator or an available timeout tool. On macOS, which does not ship `timeout`, a leaf command with the default `SIGALRM` action can use Perl's alarm across `exec` (60 seconds is an example, not a required budget):

```sh
perl -e 'alarm shift; exec @ARGV; die "exec failed: $!\n"' 60 yes > /dev/null &
pid=$!
```

This replaces Perl with `yes` under the same PID; it does not bound descendants of a shell or a command that ignores `SIGALRM`. Give each load child its own deadline. Polling loops also need a finite count or deadline, not an endless `while` or `sleep`.

**Keep argument lists as arrays, not space-separated strings.** In Bash and zsh, collect PIDs with `pids=()` and `pids+=("$!")`, then stop each owned process with `for pid in "${pids[@]}"; do ...; done`, using `kill "$pid"` inside the loop. zsh does not split an unquoted scalar: `kill $pids` can pass the entire list as one illegal PID. The same applies to test-file lists: pass `"${files[@]}"` so every selected file reaches the runner.

Stop it by exact pid before the lane reports back: for each still-owned process, wait/reap children and verify that its recorded identity is gone. Recheck identity before signalling a stored PID; a recycled PID is not the lane's process. A successful `kill` only confirms that the signal was sent, not that the process exited. Keep termination failures visible, escalate an unresponsive owned process by exact PID, and recheck exit; never use name-based kills. List resources as stopped only after this readback. A child with a surviving process or unverified cleanup is `cleanup_pending`. A coordinator that finds a finished lane's verified orphan stops it, verifies exit and records the miss as friction.

## Everything else has an owner

| Responsibility | Owner |
| --- | --- |
| Checkpoint, interruption and replacement-writer recovery | `desk:session-resumption` |
| Code review and affected re-review | `superpowers:requesting-code-review` |
| Ready-set scheduling, conflicts and dispatch | `desk:work-orchestration` |
| Intake and commitment | `desk:task-lifecycle` |
| Work accounting | automatic: the factory captures each session when it ends and reports each finished job; nothing to route |
| Evaluating a finished job | `desk:online-evaluation` |
| Delivery and promotion | the recorded repository policy and the existing repository skills |

If `superpowers:brainstorming` or `superpowers:writing-plans` is missing, work the go covers does not stop: write the design or plan yourself, get it the review it still needs, say so, and carry on. If `superpowers:requesting-code-review` or a review launcher is missing, follow `independent-review`: unless it rules that out, the main agent briefs a fresh subagent that didn't write the change. An approval the operator kept for themselves still applies. If another required native or consumer capability is unavailable, report that limitation and preserve the unfinished outcome; do not silently drop its acceptance criteria or substitute a reduced-capability path.
