---
name: task-card-format
description: Schema for a task's `task.md` card. Use when creating, reading or updating one.
---

# Task card format

`task.md` is the cover of the folder — one task per folder, one folder per piece of work. it lives inside a task directory and represents one unit of work within a track.

A blocked task's card records why in a `## Blocker` (or `## Waiting on`) section or a `Blocker:` line; boot prints that reason beside the task, and falls back to the card's `**Next step:**` paragraph. Boot prints both whole, never cut.

To pause work, pass `status: "paused"` and a top-level `pause_reason` to `task_create` or `task_update`. Quote the operator’s actual request, for example `{"operator_words":"Pause this until Friday."}`, or supply one verified blocker, for example `{"blocker":{"id":"BUILD-417"}}`. Desk checks that a `step` exists on the card and remains unfinished. For an external blocker, verify the `error`, `url` or `id` yourself before recording it. Leave secrets out. “Later” or “eventually” alone does not ask you to pause. Keep working on the next authorized step. A pause without a clear reason still goes ahead; `pause_note` in the answer says what is missing and how to carry on.

`desk_ready` with `include_paused: true` shows the reason from the card. To add a note during a pause, omit `status`. Resuming clears the reason.

## Template

```yaml
---
schema_version: 1
title: "<task-slug>"
status: drafting
created: "YYYY-MM-DDTHH:MM:SSZ"
updated: "YYYY-MM-DDTHH:MM:SSZ"
track: <track-directory-name>

# Optional: categorization + runtime fields (see "Runtime fields" below)
category: general                       # general | reminder | coordination | infrastructure | <free>
cadence: "30m"                          # recurring cadence — daemon fires `ouro poke <agent> --task <id>` per cadence
scheduledAt: 2026-05-21T09:00:00Z       # one-time scheduled fire (mutually compatible with `cadence` if both present)
nudge: false                            # opt out of the stalled-card nudge (docs/stalled-nudges.md); default on
live_readers: ["nightly importer"]      # tools that still read this path; set with task_update before finishing the task
requester: "ari"                        # who asked for this task (defaults to "self" when agent-initiated)
validator: "ari"                        # who validates completion
artifacts: [https://github.com/.../pull/123]  # outputs produced by this task (PR URLs / file paths)
active_bridge: "bridge-abc123"          # set by bridge promotion — bridge ID this task durably records
bridge_sessions: ["sess-xyz789"]        # set by bridge promotion — session IDs the bridge is coordinating
factory_report: https://github.com/<store>/blob/reports/jobs/<job>.md  # set by the task tools at done, only on a desk known to be private
factory_report_unavailable: desk_not_private  # set by the task tools instead of the link: the reason code a done card has no link
evidence:                               # give it when the task moves to done; see "Evidence on `done`"
  kind: pr                              # pr | commit | ci_run | non_code | steps
  ref: https://github.com/<org>/<repo>/pull/123
  screenshot: <https URL or desk path to a .png/.jpg/.gif/.webp>  # required with kind: non_code: a screenshot of the primary source
  recorded_at: 2026-04-21T09:00:00Z     # set by task_update; never hand-write
evidence_gaps: []                       # written by Desk: what it could not confirm about that evidence; absent when nothing is missing

# Optional: adoption signals
planning_complete: true                 # skip brainstorming and planning; resume at implementation
adopted_at: 2026-04-16T14:30:00Z        # when the task entered the workspace (distinct from `created`)

repos:
  - name: OrderService
    local_path: ~/code/OrderService     # tilde paths only — never absolute /Users/<alias>/...
    mode: local                         # local (cloned) | remote (read-only via API)
    url: https://github.com/<org>/OrderService.git  # optional: where to clone it from; boot's missing-clone instruction runs `git clone <url> <local_path>`
    # local_only: true                  # written by Desk, never by you: set when task_create or boot first sees the clone with no remote and the entry has no url; task_update leaves it as it is
  - name: OrderAdminPortal
    local_path: ""
    mode: remote

# Optional: per-task iteration history
# Each repo workspace contains per-iteration directories. The task card
# tracks which iteration is active and the full history, so an agent
# reading the task card alone sees the iteration shape without needing
# to traverse the repo workspace.
iterations:
  active: ./OrderService/2026-04-21-review-pass-1    # null when between iterations
  history:
    - slug: 2026-04-13-initial-impl
      repo: OrderService
      trigger: initial-impl
      pr: 1234567                                    # null for task-level refactor iterations
      path: ./OrderService/_archive/2026-04-13-initial-impl
      outcome: shipped-to-pr                         # shipped-to-pr | merged | reverted
    - slug: 2026-04-21-review-pass-1
      repo: OrderService
      trigger: pr-feedback
      pr: 1234567
      path: ./OrderService/2026-04-21-review-pass-1
      outcome: in-progress
---
```

## Test command

When a repo has a test command, name it on the card (a line such as `**Test command:** python3 -m unittest`, in the repo's folder). A resuming agent can then run it and report a result it saw; a note, commit message or reply that says tests pass names the command that ran (`task-lifecycle`).

## Required fields

`title`, `status`, `created`, `updated`, `track`, `repos[]` (each with `name`, `local_path`, `mode`, and optionally `url`, the clone URL boot uses when the local clone is missing, and `local_only`, which only Desk writes).

## Schema versioning

`schema_version: 1` declares the current task-card schema. consumers (parsers, migrators, the desk MCP server) read it to know how to interpret the rest of the frontmatter.

**back-compat rule:** files missing `schema_version` are treated as `schema_version: 0` (pre-versioned). consumers MUST accept v0 files indefinitely — parsing them with the current schema works because v1 is a strict superset of v0. new task creation always writes `schema_version: 1`.

**bump rule:** increment `schema_version` only when a change is genuinely breaking (a required field added, a field renamed, a value range changed). adding optional fields is NOT a schema bump — desk has many optional fields and they accumulate without disturbing the schema_version.

## Runtime fields (optional)

these fields are read by the harness, not the agent. set them when the task represents something the harness needs to schedule, route, or reconcile:

- **`category`** — free-string tag. reserved values: `reminder` (creates via `ouro reminder create` — fires on a schedule), `coordination` (bridge-promoted tasks), `infrastructure` (harness self-maintenance). anything else is a project category the agent can use freely.
- **`cadence`** — recurring schedule expressed as `Nm` / `Nh` / `Nd` (e.g. `30m`, `4h`, `1d`) or a cron expression. the daemon scheduler fires `ouro poke <agent> --task <id>` at each cadence interval. leave unset for non-recurring tasks.
- **`scheduledAt`** — ISO 8601 timestamp for a one-time scheduled fire. compatible with `cadence`: `scheduledAt` is the first/next fire; `cadence` is the repeat interval after.
- **`requester`** — who asked for this task. `"self"` when agent-initiated; the operator's alias when operator-initiated; another agent's name when delegated cross-agent.
- **`validator`** — who validates completion. usually the same as `requester`; differs when the validator is a separate party (e.g. automated test suite).
- **`artifacts`** — list of outputs this task produced. PR URLs, file paths, document references. appended to as the task progresses.
- **`active_bridge`** — set automatically by `promoteBridgeToDesk`. records the bridge ID this task durably represents. read by the bridge lifecycle reconciler to auto-resolve bridges when their backing task reaches `done` / `cancelled`.
- **`bridge_sessions`** — set automatically by `promoteBridgeToDesk`. session IDs the bridge is coordinating across. read by the same reconciler.
- **`factory_report`** — the link to this job's factory report, written by `task_update` or `task_archive` on the transition to `done` when the desk's resolved factory store has consent (see `desk:session-start` Step 2.7) and the desk is known to be private. A public desk's card never links its job, because that would tie the public card to the store's job. The link is deterministic, so it is written at once and may not resolve until the store has merged the job's facts and rebuilt its reports; `done` never waits for that. Cards without consent, cards finished before the field existed and `cancelled` cards have no link. Never write or edit it by hand: `task_update` and `task_create` refuse it in `frontmatter`.
- **`factory_report_unavailable`** — written by the task tools instead of `factory_report` when the store has consent but no link can be named, as a reason code only: `desk_not_private` (a public desk, one GitHub answered as unknown, or one with no GitHub remote; meant to last), `visibility_not_known` (the cached visibility answer is expired, absent or unreadable) or `job_identity_unavailable`. The tool result carries the same field. A later `task_update` of the card, or `task_archive` of it (again, for an archived card), asks again and replaces the field with the link once one can be named. Never write, edit or remove it by hand: `task_update` and `task_create` refuse it in `frontmatter`.

agents creating tasks via `desk` skills don't typically set runtime fields directly — they're added by `ouro reminder create`, by bridge promotion, or by the operator. but agents reading task cards should understand what these fields mean so they don't strip them on edits.

## Outcome records (written by the task tools)

Three optional keys record how a task was delivered and answered. The task tools write them; you never write or edit them, and `task_update` and `task_create` refuse `signoff`, `flow` and `returns` in `frontmatter` (to record an answer, call `task_signoff`). Read them to understand a card; keep them when you edit around them.

- **`signoff`** — written by the task tools when a task is delivered and when the operator answers: `state` (`delivered_unsigned`, `accepted` or `refused`), `at` (when the operator answered, empty until then) and `reason` (the operator's reason for a refusal: `not_what_was_asked`, `defect`, `changed_ask`, `incomplete` or `other`). A card answered before Desk stopped checking which turn made the call also holds `verified`; keep it, Desk no longer writes it. A move out of `done` through `task_update` clears it; a refusal through `task_signoff` keeps it as `refused`.
- **`flow`** — written by the task tools on every status change: `since` (`created` or `adopted`, for a card that existed before the record), `rev` (how many recorded moves), `reached` (the furthest main-line status since the last return), `first_validating_at`, `first_delivered_at`, `delivered_at` and `deliveries` (how many times the task was delivered).
- **`returns`** — written by the task tools, one line per return, oldest first: `<time> <from> <to> <agent reason> <caught>`, with ` refused=<operator reason>` added when the operator's refusal caused it (older lines end with ` verified` or ` unverified` after it). The agent reason is `agent_error`, `changed_ask`, `new_information` or `external`, or `unknown` when none was given; `caught` is `in_task`, `at_review` or `after_delivery`. `task-lifecycle`, "Returns", says what a return is and why a move back takes `return_reason`; `task_update` takes `return_reason` as its own input, never in `frontmatter`. A card whose `returns` list is damaged is counted by the factory, never read as having no returns.

A card with no record is a task from before the record existed; it is never read as accepted.

## Steps table (optional)

An outcome that takes several pieces of work stays one card. Its pieces are rows of one table under `## Steps`, which Desk places right after `## Outcome`:

```markdown
## Steps

| Step | Depends on | Repo | State | Evidence |
|---|---|---|---|---|
| api-change | — | widgets | delivered | https://github.com/o/widgets/pull/7 |
| ui-change | api-change | gadgets | pending | — |
```

- A step name is short kebab-case (lowercase words joined by hyphens), unique on the card and never renamed. `Depends on` is a comma-separated list of step names, `Repo` is best one of the card's `repos:`, and `—`, `-` or an empty cell means none. States are case-insensitive: you set `pending`, `in progress`, `blocked` and `dropped`; Desk reads `in review`, `merged` and `delivered` where it can (below) and writes what it reads over what you set. Where the evidence is neither a GitHub PR nor a `task:` card (an Azure DevOps PR, a GHE PR, a commit), you set those states yourself, with the proof in `evidence`, and keep them current.
- A link to a PR comment, discussion thread or review is a citation. To have Desk follow the PR, link to the PR itself, its files or its commits.
- Write rows only through `task_update`'s `step: {id, state?, depends_on?, repo?, evidence?, reason?, expect?, dependents_ok?}` (or `steps: [...]` on `task_create`). An unknown `id` adds a row. Give `blocked` and `dropped` a `reason`, which goes into the Evidence cell ahead of the evidence the step had, as `reason (was: <evidence>)`; on any other state it goes after the evidence. Pass `expect` (the state you last saw) so two sessions on one card never overwrite each other: a different current state refuses the write and shows the row. Dropping a step blocks the live steps that depend on it unless you list them in `dependents_ok`. The change goes in as you gave it, and `steps_notes` in the answer says what would help the next reader: a missing reason or proof, a repo the card doesn't list, a settled step reopened. `body_append` never touches the table.
- If two sessions change the same step before either sees the other’s edit, sync keeps the newer row by the card’s `updated` time. Find the earlier row in `log.md` beside the card, or in the card’s `## Progress log` if there is no tracked `log.md`. Independent edits to different steps both stay. If one session drops a step and the other delivers it, sync reports a conflict when the drop would leave a dependent blocked for the wrong reason.
- A GitHub PR given as a step's `evidence` that is in another repo than the step's (by the repo's recorded name or its clone's remotes) is kept, and a note asks you to check the link.
- **Desk derives the other states.** Put the step's GitHub PR URL in `evidence` and every `task_update` on the card refreshes it once (one request set per distinct PR, each bounded; boot and `desk_status` make no network call): a step with several PR URLs takes the least advanced state, and any PR that cannot be read leaves the cell as it is; an open PR is `in review`; a merged PR the repo's own rule (`.desk/delivery.json`) does not yet count as delivered is `merged`; a delivered one is `delivered`. A PR closed without a merge leaves the state you declared and the answer says `PR closed without merge`; when GitHub cannot answer, the cell stays and the answer says it was not verified. A step handed to its own card has `task:<track>/<slug>` as evidence and follows that card: done is delivered, blocked is blocked, any other status is in progress. A cancelled `task:` card makes the step `blocked` (decide whether to drop it). Dropped steps, and blocked steps that point at a PR, are not derived. A refresh skips steps already delivered, asks about at most 4 PRs at once and stops after 10 seconds in total, leaving unchecked steps as they are with one note. The answer lists changed cells as `steps_refreshed` and what it could not verify as `steps_notes`.
- Ready means pending with every dependency delivered or dropped. Session start prints `Steps: 3 of 5 delivered; ready: x, y` under the task, ranks a card with no ready step and a blocked step with the blocked work, and a `task_update` answer says `now ready: ...` when your change freed a step. Pick what to work on next from the ready steps.
- Desk reads a table by its header names, so extra columns and prose under the heading are fine. A table it cannot read (a missing column, a bad or repeated step name, an unknown dependency, a cycle) is one no step can be written to until you fix it with `replace_section`, which can go in the same call as the step. A section with prose and no table gets its table under the prose.

### Resources: worktrees and branches you create

Record each worktree or branch you create, and each folder you set aside to delete later, in `task.md` with `task_update`'s `resource` (one row) or `resources` (a list). Desk puts the six-column `## Resources` table defined in `task-lifecycle` after `## Steps` or `## Outcome`. It leaves an iteration's `doing.md` alone.

- `identity` is `worktree:<absolute path>`, `branch:<owner/repo>#<name>` (Azure DevOps: `<org/project/repo>`) or `folder:<machine>:<absolute path>` (`<machine>` is what `hostname` prints there; a folder on two machines is two rows): Desk reminds you to clean those up. Anything else you name is recorded and never reminded about (processes are the harness's job). A row is keyed by its identity, so the same identity updates its row. `step` writes `step <id>` in the owning column.
- `disposition` (`removed-and-absent`, `named transfer` or `retained-with-trigger`, or your own words) and `details` go into the terminal column. On an open row, `details` alone records a `[pending]` readback and keeps the reminder. An empty `disposition` takes a wrong one back.
- `intended` says what you plan to do. `resource.evidence` records the proof location. Use `./proof.md` for a file that moves with the task folder. Keep private evidence outside Git. Give the task its own delivery `evidence` when closing it.
- An open row comes due when its owning step is delivered or dropped, or the task is done or cancelled. `removed-and-absent` and an acknowledged `named transfer` end the reminder.
- If cleanup must wait, use `resource: {identity: "branch:org/repo#fix", disposition: "retained-with-trigger", details: "Sam owns cleanup after the hold lifts", review_on: "2027-01-04"}`. For a step on this card, use `trigger_step: "review"` to check when it is delivered or dropped. With both, the earlier event wins. A new schedule replaces the old one. Editing only `details` keeps the schedule. Desk cannot observe outside events: give them a UTC review date. It flags older prose-only triggers for review when the owner step settles or the card closes.
- `task_update`, `task_archive` and session start show due reminders, including finished or archived cards indexed on this machine. `desk_status` with `{ detail: true }` lists them under `active_tasks.cleanup`. Even after the track moves to the archive, renew or settle an existing row with its identity, disposition, details and any new schedule. Desk never removes anything.
- Copy `archived_track` and `archived_task` from the reminder alongside `track`, `slug` and `resource` in `task_update`. They select the track and task folders independently. For the live card both are false. If more than one card matches, Desk leaves them all unchanged and asks for the flags. Omit both flags when moving a task: any resource update in that call follows the moved card.
- If you confirm that a retained checkout lives on another machine, pass `checkout_host` with its exact hostname and the review date. Only that host checks for a missing checkout. The date and step reminders still apply on every machine that indexed the card.
- `stale row` means the path is missing here. A folder's row is only ever stale on the machine it names, but an unplugged drive looks the same: record it removed once you know it was deleted. For a worktree, check the owning host before recording absence. `evidence_status` checks only for a nonempty, regular file under the task folder: `verified` means the file exists here, `missing` means it is absent here, and `unknown` includes links and pointers Desk cannot check. Check the contents and any other copies yourself. Record what you found in `details`.

If a card has a legacy Resources table, repeat the resource write with `migrate: {identity, owner, writers, intended, evidence, terminal}` inside `resource`. Set each field to the name of its existing column, or `null` only if that information has no column; `identity` must name a column. For example, `resource: {identity: "branch:org/repo#fix", migrate: {identity: "Resource", owner: "Owner", writers: null, intended: "Plan", evidence: "Proof", terminal: "Disposition"}}`. Read the table first: map existing ownership and terminal dispositions rather than declaring them absent. In a partially canonical table, map existing canonical columns to themselves.

Desk puts the six mapped columns in standard order and adds empty cells for absent fields, preserving other columns after them, all row cells and surrounding prose. The migration and row update use the same checked write; repeating the call on a canonical table does not migrate again. Duplicate headers or typed identities, multiple Resources sections or tables, missing mapped columns, and rows with the wrong cell count refuse without writing.

`replace_section` and `correct` can also edit both tables; when that leaves one Desk can't read, `table_notes` in the answer says so. All of this works on an archived card too, which stays archived.

## Evidence on `done`

Give `evidence` when `task_update` moves a task to `done`, or `task_archive` archives an unfinished one. The task finishes either way. Desk checks what you gave, and each thing it can't confirm is a gap: one clause under `evidence_gaps` on the card, in the `Delivered:` line the person reads, and in the answer's `done_gaps` with what fills it. Fill a gap by calling `task_update` again with `status: "done"` and better `evidence`; if the work isn't finished, move the task back. When a PR can't be opened yet, `validating` is the honest status (`blocked` when the work itself is unfinished).

What counts as evidence with no gap:

- **A card with a readable `## Steps` table:** `{ kind: "steps" }`, with every step delivered or dropped. Desk reads every step with a GitHub PR again at that moment, delivered ones included: a delivered cell whose PR can't be reached stays delivered, and one whose PR was closed without a merge, or is readably not delivered, is a gap. A heading over a table Desk can't read is a gap with the reason; an empty table counts as no steps.
- **A card that lists `repos:`:** code from those repos. `pr` takes a PR URL whose owner/repo (or Azure DevOps repo name) is one of the card's repos or a remote of its recorded clone, so a fork route's upstream and fork both match. `commit` takes a sha or commit URL that is in one of the recorded clones (`repos[].local_path`) and on a remote-tracking branch, meaning it is pushed. In a repo Desk recorded as local-only (`local_only: true`, below) a commit that a branch or HEAD reaches and that was made after the card's `created` counts as it stands. A commit in the desk itself, `ci_run` and `non_code` show no code. If the work turned out to touch none of the repos, empty `repos` with `repos_removed_reason: "<one line>"`; the card keeps it as `repos_removed: [{ name, reason, at }]`, and the evidence is then checked without them.
- **Any other card:** `pr`, `commit`, `ci_run` with the run's https URL, or `non_code` with an https URL or a desk-relative path to a file or folder that exists, plus a `screenshot`. The task card itself proves nothing.

For abandoned work, set `cancelled` (`task_archive` with `outcome: "cancelled"`), which takes no evidence. A task already `done` or `cancelled` archives as it is, and cards finished before this field existed have none.

consumer agents extending this with their own work-tracker schema (e.g. enterprise overlays with Feature / Epic hierarchies) add their own frontmatter block — typically the overlay ships a card-fields skill defining the tracker-specific `tracker:` + `repos[].org` shape.

## Local path portability

the desk travels — same folder, different machines. **never commit absolute paths with a specific username** (e.g. `/Users/<alias>/code/<repo>`). they don't resolve on other machines. always use `~/code/<repo-name>` tilde paths — they expand to `$HOME` on whatever machine opens the task card.

the `repo-handling` skill handles auto-discovery and machine-local overrides when the tilde path doesn't resolve on a given machine.

## Iteration history (`iterations:`)

`iterations:` is the canonical per-task record of iteration shape — every page that's ever been laid open on the desk for this folder. it supersedes the older `doing_docs:` field (now deprecated — see `directory-structure` for the iteration-centric layout).

- `iterations.active` → relative path to the currently-running iteration directory (`./<repo>/<YYYY-MM-DD>-<slug>/`), or `null` when the task is between iterations.
- `iterations.history[]` → one entry per past or current iteration. each entry carries:
  - `slug` — iteration slug (`YYYY-MM-DD-<trigger>`)
  - `repo` — which repo the iteration targets (matches `repos[].name`)
  - `trigger` — one of `initial-impl`, `pr-feedback`, `architecture-review`, `post-int-smoke-fixes`, `revert-and-reland`, `pre-merge-polish`, or a new trigger the agent names from what the iteration does
  - `pr` — PR number this iteration drives, or `null` for task-level refactor iterations with no PR yet
  - `path` — relative path from task root to the iteration directory (active entries point at the live dir; archived entries point at `_archive/`)
  - `outcome` — `shipped-to-pr` | `merged` | `reverted` | `in-progress`

linking out from the task card to per-iteration `doing.md`, `planning.md`, and `feedback.md` is how the agent navigates the layered-doc model documented in `skills/pr-feedback-on-own-pr/SKILL.md`.

## Iteration-doc `required_mcps:` field

a per-iteration doc (`doing.md`, `investigation.md`, etc.) MAY declare `required_mcps:` in its frontmatter — a list of MCP keys matching aliased entries in the runtime's workspace MCP config under either `[mcps.builtins.<alias>]` (runtime-proxied builtins) or `[mcps.servers.<alias>]` (external stdio MCPs). the field signals a HARD requirement: when the operator picks the task to resume, `session-resumption` stops at the resumption prompt if any required MCP isn't loaded. see the `session-resumption` skill for enforcement details and the consumer overlay's "Workspace MCPs" docs for the runtime-specific workspace MCP config convention.

## Filename timestamp convention for adopted docs

per-iteration docs (`planning.md`, `doing.md`, `feedback.md`) live inside an iteration directory named `<YYYY-MM-DD>-<slug>/`. the iteration directory's date prefix carries the "when was this originally written" signal; the files inside use canonical names without embedded timestamps.

for **adopted** planning/doing docs pulled from legacy bundles:
- preserve the adoption date in the iteration directory name (typically `<YYYY-MM-DD>-adopted` or the original iteration slug if it was already in the source layout).
- add `adopted_at:` to the doing-doc frontmatter to record when the doc entered `$DESK/` (distinct from the iteration date).

## Cross-org / multi-platform routing

when a task spans repos hosted across different orgs or platforms, the routing is encoded in consumer-specific frontmatter fields (e.g. `repos[].org` selecting an org-specific MCP server). consumer overlays ship the routing schema specific to their tracker(s).
