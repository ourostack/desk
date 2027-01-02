# desk MCP server

Spawned by consumers (Claude Code, Copilot CLI, ouroboros daemon) to expose a uniform tool surface for working with a desk workspace. Tools include task / track / friction / lesson CRUD and exact-word plus meaning-based search.

## Lexical-first milestone

This server packages the [reviewed lexical milestone](https://github.com/ourostack/ouroboros-skills/commit/0eb9ea139a997c5c39394ac7b95ab02bff7331b5): correct lexical answers during startup and file changes, fresh direct fallback when readiness is uncertain, durable journal/restart behavior, one index writer, and zero orphan vectors.

Semantic scheduling and transactional recovery are not qualified yet. Repeated tombstone-policy changes fail closed but may return a generic error instead of typed `readiness_changed_during_read`. Runtime dependency packs reuse byte-identical, previously native-verified payloads with provenance; repackaging is not fresh native execution.

## Run it directly

```sh
node ./index.js --root ~/AgentBundles/<agent>.ouro/desk
```

Or via environment:

```sh
DESK=~/<your-workspace> node ./index.js
```

## Validated local recovery after a confirmed transport mismatch

Use this command only after the agent has confirmed a requested/actual desk mismatch, refused the misrouted mutation, and established the intended existing desk. It also writes a card in an existing checkout that no session binds, such as a publisher's own clone, when the caller publishes the commit itself: add `--publication deferred`. A missing-card error alone is not a mismatch. Permission, validation, containment and genuinely missing-card refusals remain refusals; this command is not an override or a machine-binding repair. [Issue #301](https://github.com/ourostack/desk/issues/301) records a motivating observed mismatch, not a selection bug fixed by this transport.

From the installed plugin's `mcp` directory, with Node meeting this package's engines floor:

```sh
node scripts/local-recovery.js \
  --root "/confirmed/existing/desk" \
  --operation task_update \
  --input-file "/private/recovery-input.json"
```

The JSON file holds the ordinary tool arguments, for example `{"track":"ops","slug":"example","status":"processing"}`. Omit `--input-file` to read JSON from stdin. Never put the payload or secrets in command arguments. Inputs are limited to 1 MiB. Supported operation names are deliberately limited to `task_update`, `task_create`, `task_archive` and `desk_save`; there is no focus, sign-off, doctor repair or arbitrary-tool escape hatch.

The client starts our ordinary `bootstrap.cjs` as an owned stdio child, then uses standard MCP `initialize`, `tools/list` and `tools/call` requests. The bootstrap retains our existing Node selection and dependency-pack handling. The complete `index.js` front door, shared admission, authority/person/state-branch gates, card validation, journal and exact-path commit/push handlers run unchanged. No global installation, current-session MCP restart, manual binding, alternate validator or raw-handler call is needed.

For a local write, [isolate the checkout before startup](../README.md#keep-authorized-desk-writes-local) and pass `--publication deferred`. Omit `desk` from the tool arguments. The client passes the flag to the owned server, which commits on the selected branch without starting a push. An inherited `DESK_PUBLICATION` variable is cleared. A successful commit with no queued log returns `effects.push: "deferred"` and exit `0`. Other processes can still publish the checkout.

Pass `--activation-config` and `--person` only for the existing, authorized launch context; the runtime still decides authority. `--state-branch` is accepted only when it matches the branch already declared in that activation context. It cannot replace that declaration. An inherited card-guard commit override is refused. No cwd-derived workspace is substituted. The explicit root must already exist and resolve to a directory; missing or inaccessible roots never fall back or trigger setup.

Before dispatch, the client reads detailed `desk_status` in its newly owned server, compares its actual root to the requested root's resolved real path, and checks the reported write scope. A root mismatch refuses before the operation. Pending status and a `status_error` explicitly asking to call `desk_status` again are read again, with a pause, within the preflight budget; other status errors refuse at once. The last status error is available as `status_error` in the report, with the same redaction as `result`.

By default preflight has 60 seconds, the dispatched mutation has up to 60 seconds of its own counted from when it is sent, and the total budget is 100 seconds, so the mutation has at least 40 seconds and the command can report before a 120-second command limit. For a busy machine, `--timeout-ms 900000` instead gives preflight and the write 15 minutes each, with a 30-minute total budget. The value must be a positive whole number of milliseconds, at most 2147483647. Use a background command if the host would otherwise stop it first; allow extra time for child shutdown. A timeout report names `--timeout-ms`, the budgets and whether dispatch occurred. Never resend an uncertain write: read back first.

Cached detail is usable only when its timestamp belongs to this newly owned server session; older or undated cached detail refuses. A cached pre-admission scope that does not match is read again, never overridden; a current scope mismatch refuses. `preflight` retains the current/cached distinction, timestamp and scope. This does not call old cached detail in the misrouted host fresh. The mutation is sent at most once; its runtime authority gates remain active.

The command writes one local JSON report and exits:

| Exit | Meaning |
| --- | --- |
| `0` | The tool reported completion, no pending push is claimed (with `--publication deferred`, the push is reported `deferred` and left to the caller), and any expected Git commit was observed through a HEAD change. This is not a project's code-delivery claim. |
| `1` | No mutation was dispatched: input, root, admission, scope or transport preflight refused. |
| `2` | Partial or unknown effects: tool/parse/transport failure after dispatch, missing commit evidence, `commit_failed`, `commit_queued`, `push_pending`, `push_blocked`, or uncertain child shutdown. |

The report retains `operation`, `requestedRoot`, `actualRoot` when available, `preflight`, `result`, `effects`, local `git.headBefore`/`headAfter`, `transport.pid`/`shutdown`, and concrete `readback` commands. Tool-result string values matching input strings are redacted, and our shared credential scrub also covers runtime error text; the original JSON remains the source for exact card/file identities. Raw parser errors and child stderr are not printed. `effects.mutation: "not_dispatched"` establishes only that this client sent no mutation; admission may still create derived runtime state or perform its already-declared state-branch checks. `reported_applied` is the tool's account, not an independent diff. `reported_complete` covers `nothing_to_commit` and `already_archived` without claiming those responses prove unchanged files. An `isError` response alone never establishes unchanged files. A changed HEAD is an observation, not attribution against a concurrent writer.

A `task_update` `log` is written before the call returns. Without deferral it is committed later by Desk's background writer, which commits only the entries Desk wrote: text anyone else has in a log stays in the file, uncommitted, and what they staged stays staged. The reply's `uncommitted_text` says when the log holds such text.

Under `--publication deferred` Desk commits that one log entry locally in the same session, the way it already commits the card, so a later `task_archive` is not blocked by an untracked or changed `log.md`; nothing is pushed. Recovery then reports the committed log like any other local commit: `commit: "committed"`, `committer: "this_session"`, `desk_push: "deferred"`, `effects.log: "observed"` once the entry is at `HEAD` and `HEAD` moved, and exit `0`.

This commit too holds only the entries Desk wrote: another writer's text stays in the file, uncommitted, and `task_archive` refuses the log while it is there. If the checkout cannot commit (a detached `HEAD`), the entry stays uncommitted and the queued result below applies.

Recovery accepts that admitted queued result without waiting: `status: "partial"`, `code: "commit_queued"`, exit `2`, `effects.mutation: "reported_applied"`, `effects.commit: "queued"` for a log-only call, and `queued: {path, state, committer}`.

`state` is `pending` while the path is not at `HEAD` or its bytes differ from the `HEAD` blob and `committer` is `background_worker`, or `next_session_start` under `--publication deferred`, which schedules no worker.

In a mixed call `effects.commit` keeps the card commit's own observation and `effects.log` carries the log's `queued` or `observed`.

Readback is qualified: it reads the log only through a root-contained, link-free directory chain pinned by an opened descriptor, and when the log is not yet at `HEAD` it lists Git's names for the path without reading its bytes.

If the path is ignored, missing, linked or relocated, or a read of a log already at `HEAD` cannot be completed or its identity changes, the log's state is `unknown`: the call stays `partial` with the same do-not-resend receipt, never `observed`.

A log not yet at `HEAD` is `pending` on Git's listed names alone; its readability is not checked. Observation shows the entry's bytes at `HEAD`; it does not say who wrote them. If the writer already committed the entry when recovery looks, the ordinary `observed`/exit `0` rules apply.

Never resend a queued log; it would duplicate the entry. A `logged` result without the queued marker, or any other unknown result, stays `unexpected_tool_result`.

`effects.push` reports a scheduled push as `pending` even if `result.desk_push_blocked` records a previous failure. The client does not poll for delivery. `published` confirms the default branch and `pull_request` confirms only the review branch. `blocked` means Desk could not start delivery or found no upstream. `not_applicable` means there is no remote. A commit failure or a timeout can leave the real card write applied. Read the named card/files and local status, HEAD, last commit paths and upstream in the confirmed desk before considering another mutation. Do not automatically resend, retry a permission/validation refusal elsewhere, or replace this path with unvalidated card edits.

The owned bootstrap is closed on every outcome, with bounded EOF/SIGTERM shutdown; the scheduled push keeps its ordinary lifetime. At the agent's reporting boundary, use `desk-problem`'s existing `broke / means / fix / file / tell` fields, keeping private roots local and public filings generic. This JSON transport report does not replace that block or change any published MCP result schema.

## Factory capture, delivery and store pipeline

Claude and Copilot end/stop hooks write protected local markers; detached derivation credits each session's time to the task its main agent declared with `task_focus` (inferring a task only where nothing is declared) and writes consent-gated local facts. Each session start runs the bounded boot-check registry and starts delivery detached: one sweep, then a flush of every consented store that sends only transformed published facts as one intake pull request per machine per store. Task completion queues finalization, which the end-of-turn hook and the boot check run as `finalize`. The factory CLI exposes `derive`, `status`, `flush` and `finalize`, validates store intake (published facts and waste labels) with `validate-pr`, builds deterministic reports and cross-job waste rollups with `build`, compares a desk's real work in a window with the factory's jobs with `reconcile`, and derives a hashed report URL with `job-link`, which `task_update` and `task_archive` write into the task card as `factory_report` on the transition to `done` when the store has consent and the desk is known to be private (any other desk's card records why in `factory_report_unavailable`, and a later `task_update` fills the link once it can). `desk_status` and `desk_doctor` report the bound desk's store, consent per store, undelivered and quarantined counts and the last flush result code as `factory`, with no path, secret, account or content. `evaluate` prepares bounded briefs for the waste evaluator when a task reaches `done`, and `evaluate-accept` checks the evaluator's labels before they join the local outbox; delivering those labels is not wired yet. The live delivery proof against the public store is separate milestone work. See [the factory capture and pipeline contract](../docs/factory-local-capture.md) for privacy, commands, formulas and recovery boundaries.

## Tools exposed (22)

For explicitly requested session explanations, the maintained CLI also exposes `node scripts/factory.js context-request --store <owner/repo> --job <public-job-id>`. It allocates one generation and one independent privacy slot for that invocation, separately from unattended maintenance's daily allowance, without changing its ledger. All source, consent, billing, retry and publication guards remain; the ordinary background loop cannot promote itself into requested mode. See [the requested-context contract](../docs/factory-local-capture.md#explicitly-requested-context) before use. Publication still uses ordinary `flush`.

Eligible whole-session Copilot sources whose raw logs are gone can supply a bounded native conversation projection for context only. The projection is source-bound, private, partial and untimed; it does not change numeric derivation or turn reported replies into verified execution. The reader must support unplaced chapters before these explanations are published.

**Runtime CRUD:**
- `task_create`, `task_update`, `task_archive`
- `track_create`, `track_update` (on a Git desk, each stages the `track.md` it writes; `track_update` skips that when the file already held unstaged changes)
- `friction_add`, `friction_rollup`, `lesson_add`
- `desk_save` — commit existing files or write and commit the text you supply.

**Saving in another desk.** Pass its registered name, repo or absolute folder as `desk` on each `desk_save` call. Give `paths` for existing files or `files` for text to write. Both `paths` and `files[].path` are relative to the selected desk. Select a nested desk separately. In another Crew, use the alias your GitHub account has on that roster (`desks/<alias>/`); `files` can also write `_shared/`. When you pass `desk`, the reply includes `desk_root`.

**Waiting for a GitHub Actions run.** Put the run, attempt or job URL in the step’s `evidence`. When you open the card with `task_focus` or `desk_context`, or edit it with `task_update`, `step_runs` lists finished checks by step, URL and conclusion. A job link shows that job’s result. A status or conclusion Desk couldn’t verify reads `unavailable`. Desk waits 2 seconds for GitHub. A slower check goes on for up to a minute after the reply, whose `note` says so, and if you open or edit the card again soon after, you get its result. A result with `seen_at` is from an earlier check, because GitHub didn’t answer this time. Desk forgets these results when its server restarts, which it does after 3 minutes without a call. Desk omits checks still in progress and never changes a step based on a result. Increase `desk_context`’s `token_budget` to see results counted in `step_runs_not_shown` or unchecked GitHub links counted in `settled_links.unchecked_omitted`.

**When a card isn't on this desk.** `desk_context`, `task_update`, `task_archive`, `task_signoff` and `task_focus` look for it on every desk registered on this machine, and leave out a desk that doesn't answer within a few seconds. The answer names the desk that has it and how to reach it there, says if it is archived on this desk, or lists the desks Desk looked on and any it couldn't read. In a Crew, Desk looks only in your own folder.

**Pausing work.** Give a reason with `status: "paused"` in `task_create` or `task_update`, as a top-level `pause_reason`: `{"operator_words":"Please pause this."}` or `{"blocker":{"url":"https://example.org/build/42"}}`. “Eventually” alone leaves the task moving. A note on an already paused card needs neither field.

Desk checks a `step` against the card’s unfinished steps. It checks the form of `operator_words`, `error`, `url` and `id`. Quote the actual request and verify external evidence yourself.

**Background pushes.** A card write commits only its own files. The background worker also pushes earlier local commits. When both branches have advanced and Desk can push every local commit directly, it merges the original histories. That lets Git recognize an earlier edit even when unfinished work keeps the checkout behind. Desk replays changes instead when it must omit a commit, Git has replacement objects or the workspace requires a pull request. If the remote rejects the merge because it requires linear history, Desk fetches again and retries with a linear replay.

When two sessions change the same field in a task or track header, sync keeps the newer value by `updated` time. If the times match or either is missing or invalid, sync compares the original commit times for that card. The log says “Other edit” because the order of the edits is unknown. If Git can’t supply the times needed to decide, the save stays pending.

Look in the task’s tracked `log.md`, or in `## Progress log` on a track or a task without a tracked log. For example, the log quotes the other `scope` without changing which work belongs on the track. For custom fields, structured values and credential-like text, the log gives a `git show` command instead. Run it in the checkout that synced the card: Desk keeps the original card under a local `refs/desk/header-edits/` ref and doesn’t push that ref.

On a personal desk, a direct replay sends the oldest saves first in small batches. If another writer moves the remote, Desk checks which saves still need to go and retries with a smaller batch. If you undo an edit and then make it again, publishing the first edit does not count as publishing the second. Desk leaves the checkout in place until the remaining saves are accounted for.

In a partial clone, comparing local changes with the fetched branch can still require file contents from the remote. Desk uses its usual fetch account selection for that read. If the comparison fails, Desk leaves the count unknown and stops before replaying or pushing.

Save replies, session-start summaries and session-end checks count pending commits using only the objects already on this machine. If session start cannot count them locally, the background worker checks them when publication is enabled and the remote has not refused the connection or access.

During replay, Git lists the paths each commit changed and checks the private worktree without waiting on the shared checkout’s file monitor.

If Git can’t give Desk a complete path list for a save, the whole batch stays pending.

If a cherry-pick times out,
Desk replays the same commits once more in a clean private worktree.
A second timeout stops that push and leaves the commits pending.
If Git replacement refs could change which versions get published, Desk stops at the first timeout.

When a push is blocked, `desk_status`, session start and the card tools list each file once and say when Desk last tried. `desk_push_failed_at` in a card tool's reply is that time. If `desk_push` is `pending`, the save is queued for a new push. Once every commit that was blocked has reached the remote, even through your own `git push`, those answers stop reporting that block.

After a push, Desk checks the same branch and upstream for new commits. If the checkout is still detached or points to a different branch or upstream when Desk needs to continue, it leaves the remaining commits local. Once you return to the original branch and upstream, the next sync can send them.

On a personal desk, a successful push can leave the checkout behind. If local changes block incoming updates for more than an hour, session start, `desk_status` and `task_update` name the files and when the block began. Check `git status` and preserve those drafts before retrying. When a working file already matches the incoming bytes, Desk can catch up without rewriting it. Before replacing a different staged version, Desk saves the index under `refs/desk/abandoned-index/`. List the backups with `git for-each-ref refs/desk/abandoned-index/` and inspect a file with `git show <ref>:<path>`.

If a checkout update stops, sync can recognize files Desk wrote even if upstream changed them again. If a draft blocks the update, you can still save other files. Once the draft is resolved and your saves reach the remote, sync can catch up. If the branch or its history changes and Desk can no longer verify a file as its own write, it leaves the file alone.

While Desk updates the index for a sync or an archive it holds `index.lock`, which names the Desk process and its prepared index. The next sync, save or archive clears a dead process’s lock. On Windows that also works when another program has that process’s number by now, unless an older Desk made the lock, or a sync left it in place while it couldn't tell whether the branch had moved, or the checkout is on a network disk or one without hard links. Desk never clears a lock that a running process or another Git writer holds. If that lock blocks `desk_save`, wait for the writer to finish, then follow `commit.route_around.steps` to check the files and save only your changes. If Desk reports that it could not check the index, preserve `index`, `index.lock` and the prepared index it names, and compare `git diff --cached` with `git diff` before retrying.

After a squash merge, sync can bring a Crew checkout on the default branch up to the fetched tip. Unrelated untracked files stay in place. Staged changes, edits to tracked files and untracked files in the way of the update stop the checkout from moving, even if Git ignores those files or their contents match the incoming files.

You can keep saving while the checkout is behind. Once Desk verifies the earlier publication, the next sync sends only the newer saves still missing from the remote. It applies them to the latest fetched files in a separate checkout and follows the workspace’s usual conflict and pull request rules.

Before a direct push or a pull request, Desk records the exact commit and the saves it contains. If the worker stops before confirming a push, the next sync checks the fetched history before retrying.

While the checkout is behind, Desk keeps the replayed commits under local Git references in `refs/desk/crew-replays/`. Leave these references in place so Desk can verify a squash after the pull request branch disappears. Desk removes them when the checkout catches up. If a teammate published a later change to the same file, Desk holds the earlier draft for review and can still send independent saves.

The save reply counts waiting saves when Desk can verify them. In `desk_status`, `sync.unpushed` counts waiting commits; `null` means Desk cannot verify the count. For example, if sync stops just after a merge, the count stays unknown until Desk checks which saves still need publication. Git’s `ahead` count can include drafts published together in a squash. If the worker reports that it published the saves but the checkout is still behind, preserve local edits and let sync catch up. Do not repeat the save.

Desk checks incoming paths and their parent folders before writing. Git uses the fetched `.gitattributes` for incoming files and prepares the originals for rollback, even when the update only deletes files. If a required conversion fails, fix the filter and retry. A clean tracked file can make way for a folder or change spelling, and a folder can become a file if it holds no drafts. When a tracked symbolic link changes, Desk updates the link without writing through it.

If another writer takes a new path during sync, Desk leaves the branch and index in place. Files already created stay on disk because someone may have edited them. Run `git status --short --ignored` and `git diff --name-status HEAD '@{upstream}'` to compare paths. Preserve local work before retrying.

Desk checks the whole local history and every file it touched, including deletions and changes later undone. If an old save is missing from Desk’s records, a unique upstream change with the same paths, file modes and exact bytes before and after can verify it. When the receipt covers the local tip and the files match at the recorded merge, sync follows later edits by teammates. It never replays earlier drafts over them.

If a publication receipt was cleared, Desk checks the fetched history for a unique matching change for each save in order. One exact squash of the whole batch can also verify it when each file changed only once. Otherwise a teammate’s matching final text could hide an earlier local draft. Older records without a receipt field still allow an exact squash of a single card.

**If Crew sync stops**, use the published files for current results. Review `git status`, `git log --format=%H --name-only '@{upstream}..HEAD'` and `git diff HEAD '@{upstream}'` in the Crew checkout. The log includes changes that cancel out in the diff. If the merge already differed from your saves or Desk cannot prove every change, sync may offer local recovery.

Only choose recovery if you want to switch to the fetched files and keep unpublished or unverified saves separately. Run `node <plugin>/mcp/scripts/sync-push.js --root <crew> --recover-crew <value>` with the exact value from sync. It names both commits as `<local>:<fetched>`. If the publication receipt is missing, the value ends in `:unverified` and recovery lists every local commit since the branches split and every file those commits touched. Some saves may already be on the Crew.

Desk saves the old tip under `refs/desk/crew-recovery/<local>` before changing files, then lists the commits and files to review. Inspect a saved file with `git show <ref>:<path>`, or use `git show <commit>:<path>` to see an earlier edit that a later save undid. Recovery never pushes. If either tip changes or the receipt appears or disappears, run session sync again and review the new result.

**If tracked drafts block recovery**, the same command makes a local copy and stops without switching. It names each file, says whether the edit is staged, unstaged or both, and gives the time Desk first saved that exact edit. The time stays the same on a retry, even when other files have changed since.

If an older copy can't be read, or only Git's filters report a change, Desk says it can't tell when it first saved the edit. Desk cannot tell when an edit was made, so it marks file times as unverified.

Desk stores the index and the raw working bytes as separate commits, even when Git's filters make a working file look identical to its staged version. It reads both back before reporting the draft ref under `refs/desk/crew-recovery/`.

Run `git diff <draft-ref>~2 <draft-ref>~1` for the staged changes and `git diff <draft-ref>~1 <draft-ref>` for the working changes. Untracked files stay out of both snapshots.

Retrying with the same local tip, staged tree and working bytes rechecks and reuses the same draft ref. A different snapshot gets a new ref. Desk never replaces or removes a previous backup.

The host cannot yet confirm that every writer has exited and prevent new writers from taking the files through the switch. A timestamp, a process list or a saved copy cannot provide that guarantee. Leave the checkout intact and use a separate checkout for current work. Only retry the switch after the owner has reconciled the drafts and the checkout is clean.

For a clean recovery, Git reserves `HEAD` and its branch before Desk checks the branch name and installs the fetched files. Desk holds the index lock through the branch update. If another Git writer holds a lock, wait for it to finish and run session sync again.

Squash updates need a complete index in the checkout’s `.git` directory, a filesystem that supports hard links and Git with `--attr-source` support. Desk holds them for sparse checkouts, split indexes and separate Git directories. Linked worktrees stay on their own branches.

If another push worker already caught up, `sync-push.js` checks Git before reporting the checkout behind.

In a Crew checkout with Git replacement objects or history grafts, Desk leaves pending pull requests and the checkout alone because the apparent history can differ from the commits the remote holds.

**Working in a linked desk checkout.** Start the session in a feature worktree of the selected desk, including a folder inside a sparse checkout. Check `desk_status.root.path`. Desk verifies the worktree against Git’s registration. Leave `desk` out: it still selects a registered desk, never an arbitrary checkout path. A host project takes precedence over the process’s working directory.

If the local default is missing, run `git fetch origin` and `git remote set-head origin --auto`. Desk pushes each card change, including `task_update` log entries, to this branch and opens or updates one pull request. `desk_pr` names the branch, base, exact head and URL. `desk_pushed` confirms the branch push; check the PR for merge status. Background sync leaves this checkout alone.

Your own commits on the branch go up with the card change, and `desk_note` says how many. Other uncommitted files, staged or not, stay out of the commit and stay as they are.

Desk stops before editing when the push or pull request couldn’t work: the remote branch holds commits this checkout lacks, the default branch changed the same card or the desk’s publication settings since your branch left it, or the branch’s pull request is already merged or closed. It also stops when the card itself holds an uncommitted change. The error says which, and what to run.

If the default branch advances during the write, Desk can still send the original commit when it verifies that only unrelated paths changed.

If `task_update` returns `commit_failed` with `commit.route_around.push_attempted: false`, **keep the files staged and do not repeat the write**. Desk stopped before pushing, but another writer may have published the commit.

Follow `commit.route_around.steps` to check the remote branch, all PR states and the files on the default branch. If the change is missing, the supplied `--publish-saved` command rechecks the checkout and sends only that saved commit for review. It refuses conflicting changes, including a log whose task moved.

If another change went up from this branch since, it names the `desk_save` call that saves this one by itself. After merge, run `published_when` to verify the files. If Desk could not save a checkout record, only inspection is available.

If Desk loses confirmation after starting a push, `commit_unknown` means the change may already be on the remote. If another writer published the saved commit or confirmation was lost, use `--recover-publication` from the reply to verify the PR and reconcile the staged checkout without pushing again. Both recovery commands ignore an earlier PR on the same branch when it had a different head and its merge was already in the saved commit’s base.

If `task_archive` returns `archive_pending` with `route_around.publication`, **leave the move staged and do not repeat it**. Run the comparison in `route_around.steps`. If it succeeds with no differences, run the supplied `sync-push.js --root … --recover-publication …` command. Stop and preserve the files if either check fails or there is no checkout record. An older release cannot supply a missing record after the push.

Recovery verifies the exact open PR or its merge, including a squash merge. The merge and current default branch must still match the published files and deletions. Unrelated changes can stay. `reconciled` means Desk advanced only this worktree’s branch to the published commit without pushing or rewriting files. Continue on the same branch while the PR is open. After merge, run `git fetch origin` and `git switch -c <unused-branch> origin/<base>` in the linked worktree before the next card change.

`task_archive` rewrites Markdown links into and out of the task in the same commit as the move. It skips `_worktrees/`. `links.rewritten` lists the files it changed. `links.not_rewritten_count` counts every link it could not rewrite and every file it could not check or update. `links.not_rewritten` shows up to five examples with reasons. Long fields end in `…`. The archive still happens. A non-Git desk gets the same rewrites without a commit.

When `desk_save` or `task_update` returns `commit_queued`, Desk wrote the change locally and recorded it for retry after Git ran out of time. **Do not repeat the write.** Call `desk_status` in that desk to see which files still wait. A file can leave the list if it was changed or unstaged, so check Git history before reporting it committed. After a push deadline, the worker gives the next fetch and push up to three minutes each instead of one.

`commit_failed` means the commit failed, and `commit_unknown` means Desk could not tell whether it landed. Follow `commit.route_around` before another write. `commit.reason` retains Git stderr, or a process error, signal or exit status when stderr is empty. From a feature branch that is behind, `desk_save` and `task_update` don't publish a card over a version of it that another session put on the default branch: the reply gives the commands that take that version in first. Successful card commits and non-Git updates still return `updated`.

If a feature worktree's publication PR merges after `commit_unknown`, **do not repeat the update**. Run the comparison and the `sync-push.js --root … --recover-publication …` command from the original `commit.route_around`. Plain sync skips this checkout. Recovery fetches the default branch and verifies that it contains the recorded PR head, with the same tree. It fast-forwards only the original feature branch from the publication's parent, leaving the index and files untouched. After `reconciled`, make the next update. If the record is missing, another writer is active or the files, branch or index differ, preserve the work and report the reason.

Index entry counts do not diagnose damage: a deliberate staged folder deletion can remove most entries. [Scoped commits](src/util/git-stage.js) preserve HEAD outside the named paths; [remote publication](src/util/main-publish.js) seeds a unique private index from the target branch and checks the whole built tree, refusing unreadable captures, failed comparisons or changes outside those paths. A missing real index can be rebuilt by staging waiting logs without turning unrelated missing entries into tree deletions. [Publication regressions](../../../tests/desk/mcp/__tests__/runtime/publish_guards.test.js) cover reconstructed and corrupt indexes, declared deletions, lost private indexes and overlapping publishers.

After `task_archive` returns `archive_pending`, keep the archived folder and index intact and follow its named repair action before retrying the same track and slug. Retry checks publication first. When the original folder is gone from disk but still in HEAD, Desk checks that the archived files match the original paths, content and Git modes. Another writer may already have committed matching archived files, such as `log.md`. The index must either match HEAD at both folders (an [unstaged move](../../../tests/desk/mcp/__tests__/tools/archive_state.test.js)) or hold the [complete staged move](../../../tests/desk/mcp/__tests__/tools/_archive_staged_retry.js), including any expected track-link update.

If the move already updated the link in `track.md` on disk, Desk includes that edit only when it matches the update derived from HEAD, allowing line endings that Git normalizes. Extra or changed entries, partial staging and outside edits to a required track update stay pending. A worktree publishes only the entries Desk checked, leaving later edits staged. Do not unstage anything to force recovery. See the [recovery checks](src/tools/archive-state.js).

When another commit saves only the matching archived log, Desk can check the staged move and recommend `task_archive` directly in `route_around.steps`. Run the read-only comparison first. A retry leaves staged edits to other files alone. It reports possible unfinished Markdown links and JSON citations in `links.not_rewritten`. Check `git diff --cached` before publishing those edits.

If another writer briefly holds Git's index lock, `task_archive` waits up to three seconds, checks the branch and index again and then stages the move once. It finishes even if that writer staged or committed the matching archived `log.md`. Edits made to the files during the wait stay on disk for the next save.

If staging still fails, the [recovery check](src/util/finish-commit.js) can return `ready` (exit 3) with `--check-archive` when nothing changed in either task folder, or another writer staged or committed only the matching archived `log.md`. A task needs no log for this.

This also covers an archive that updated its links in `track.md`; another writer's staged or committed edit to that file stops the check, and `task_archive` refuses to finish while the card on disk mixes the archive's link update with another edit.

If the archive changed only the task's state there, `task_archive` finishes the move and names the card in `links.not_rewritten`. If the archive left the card alone because someone was editing it or had already updated it, the retry does too and lists them in `links.not_rewritten`.

If the archive stopped before it wrote to `track.md` and someone else has uncommitted edits there, the retry finishes the move, leaves that file alone and lists it in the same place. Nor does it stop an archive that rewrote links in other files, or the card and other Markdown it moved.

Desk records what the archive or a retry is about to write to each file, just before it writes it, so an archive that stops before staging can be finished too. The retry commits a changed file only when it holds exactly something Desk recorded.

An earlier run may have staged the whole move before a retry rewrote the card; the check still returns `ready`, and `task_archive` replaces only staged versions Desk recorded.

If the archive stopped before it wrote the card's status, call `task_archive` again with the same `evidence` or `outcome`; without either it answers `archive_pending` and says so.

If someone has committed the moved folder by then, it answers `already_archived` with `card_status`, changes nothing, gives the `task_update` call that finishes the card and lists files that still link to the old folder in `links.not_rewritten`.

On another branch whose archived folder isn't on the default branch yet, the reply says to merge that branch first, because Desk saves the card there; a linked worktree with its own pull request doesn't have to.

Another edit in a linked file stays where it is and the file is listed in `links.not_rewritten`; the check still reports the move as committed. Another edit in the moved folder, or one already in the card when the archive began, stops the retry.

Other cards' logs can be in the same commit, and unrelated commits can land before or after it. Merges are fine too. The check compares what the folders hold now, so a change that was later undone does not count. Any other difference in either folder, a switched branch or rewritten history stops the retry.

On exit 3, follow the supplied `task_archive` step in the same checkout. It verifies the moved files before staging them. Repeat the check to confirm that the entire move landed (exit 0). The check keeps the capture for repeat reads, including large archives that use `--capture-id`.

When a recovery step runs `finish-commit.js --commit`, an unrelated commit can land between the check and the branch update. Desk checks the original change again up to three times and commits only on a parent that passes every check. If Git cannot confirm whether the commit landed, Desk stops and asks for a read-back.

**Teammate notes (Crew):**
- `note` — with to, subject and body, leave another member of a shared workspace a dated, attributed note: one new file in `desks/<them>/_inbox/`, written through a pull request the tool merges at once; refused for someone not on the roster and for an exact duplicate
- `note` with ack — the recipient marks a note in their own inbox acknowledged once the operator has seen it; the file stays, and session start stops listing it. Session start lists the open notes, oldest first, at most five

**Improvement cards:**
- `improvement_open` — open an improvement card on the desk, find it already open, or reopen a closed one; Desk builds every title, and the call commits exactly the card file
- `improvement_next` — claim the oldest open card (or the lead card of a cluster via cluster_id) as standing, pre-authorized work; allows unattended maintenance sessions when opted in via DESK_AUTONOMOUS_DRAIN=1 or _meta/friction-drain.json with autonomous: true, while refusing headless evaluator sessions ([the loop](../docs/factory-local-capture.md#the-improvement-loop))
- `improvement_update` — ships the card (or a whole cluster via card_keys) with one countermeasure pull request, records any other fix by closing it as fixed_without_pr, releases a claim, or closes as wont_fix, duplicate, not_reproducible or reconciled, optionally archiving matching friction entries in the same commit (archive_friction: true)
- `friction_rollup` — scans open entries across _meta/_friction, track _friction files (excluding _archive), the older _meta/friction.md and open improvement cards, clusters them by root cause, reports drain_due and ranked ready_clusters, optionally reconciles linked GitHub issues/PRs in one batched GraphQL query per repo (reconcile: true, and apply: true to close/ship resolved cards and archive entries in one commit), or archives a cluster's friction entries (apply: true, archive_cluster, resolution), leaving any improvement cards in it open and naming them

**Declared focus:**
- `task_focus` — the session's main agent declares the task it is working on, as a track and slug or with `clear: true`; the factory reads the call from the transcript to credit the session's time to that task. It returns the card's status, its next step with a reminder to compare the work with the person's own words before handing it over, and its last 5 progress entries (each cut to 300 characters; a card found only under the archive folder is marked archived), writes nothing and needs no write authority. `task_create` takes a focus flag to declare a new task in the same call. Desk holds the focus in memory for the session, never on disk (when the idle proxy releases the server, the proxy keeps the focus in its own memory and the next server restores it after checking root, scope and card; a focus that cannot be restored is reported as unknown, never as no focus), and adds a focus_note hint, worded for the main agent, to `task_update` and `task_archive` on another card and to every task tool call until the session declares a focus or clears it on purpose. A subagent never calls it. Archiving the focused card leaves the focus as it is (the factory keeps crediting the declared task until the next `task_focus` call), and moving it with `task_update` carries the focus to the new place.

**Sign-off:**
- `task_signoff` — records the operator's answer to a delivered task: accepted or refused. A refusal also takes the operator's reason (not_what_was_asked, defect, changed_ask, incomplete or other) and the agent's own reading of the cause (agent_error, changed_ask, new_information or external); one that is missing is recorded as unknown, and the same call with it fills it in. A refusal puts the task back to processing (an archived card is brought back to the live tree first) and records the return. A card whose whole track was archived into the desk's `_archive/` is found there too: an acceptance is recorded where the card is, and a refusal is refused with the `git mv` to run first (the track back, or only the task when a live track of that name exists), because a task cannot be worked in an archived track. Desk records the call as the operator's answer and does not check which turn made it; repeating the same answer changes nothing, and a different answer replaces the one held. The card's sign-off block no longer gets a verification flag; a card answered earlier keeps the one it has. It returns the one sentence the agent says to the operator, and never any card text. A subagent never calls it.

**Cheap moves:**

**Status:**
- `desk_status` — session-start-safe MCP health. Compact by default (one health word, why it is not ready, what to do, one sentence about search, root, sync and pointers); `detail: true` returns the full root, activation, runtime and search payload
- `desk_doctor` — healthy-runtime confirmation or precise failure diagnosis and remediation; `{"reindex":true}` re-reads the desk into the session's search engine and waits until exact-word search is current; `{"repair":"switch_state_branch"}` runs the repair described under [Handshake first, then admission](#handshake-first-then-admission); it also counts the private partitions the retired manual measurement ledger left under `<state home>/ouroboros-skills/desk/work-ledger/`, without opening, moving or deleting them

**Skills:**
- `desk_skill` — reads Desk's skills through the server, for a client that cannot load them as plugin skills (claude.ai, ChatGPT); no name lists them, a name returns that skill's text. On a hosted Desk, a skill that needs a shell opens with what can't run there.

**Search:**
- `desk_search` — search for exact words or a task's exact slug. With no query, or `newest: true`, it lists documents by update time, newest first, inside the since/until window
- `desk_recall` — meaning-based recall; until the model and vectors are ready it answers with exact-word matches and says so
- `desk_ready` — ranked ready-queue over active non-terminal tasks: skips blocked and waiting tasks, and those whose steps wait for a date that hasn't come (`Waits for 2027-01-05`, or `Look again by:`). Tasks with an open item under `## Asked for` come first, then those that unblock other tasks or have ready steps, then status and recency. The [work command](../docs/work.md) opens agents in the same order. Pass `include_paused: true` to include paused tasks and their recorded reasons.
- `desk_context` — deterministic token-budgeted context bundle for one task (`task.md` with its next step and the same handover reminder as `task_focus`, parent `track.md` scope, tail of `log.md`, matching shelved lessons from `LESSONS.md`, artifact/evidence paths, and the card's current revision `{ hash, mtime_ms }` for conflict-safe updates)

Before archiving an untouched task here, check `task.unfinished_steps` and `log_tail.decision_review` in `desk_context`. Before the first dated heading, each top-level bullet like `- 2026-03-03: Sam approved the plan` starts a log entry, even without a blank line. When a card is too long to return whole, `task.decision_review` quotes decisions from the part left out. Unfinished steps come from the Steps table or unchecked items, independent of the log. Excerpts are not an approval check: pass `log_tail.read_full` to `desk_search` to read the full source. For a `task_archive` with `desk`, use `desk_search` with `desks: [registered name]` for that desk's card, log and plan instead. `desk_context` is local only. An unreadable log leaves the decision unknown.

After a move, `desk_recall` and archive-inclusive `desk_search` hits can name the original `task_log` even when only the plan mentions the work. Read it with `desk_search` using `desks: [hit.desk]` and `path: hit.task_log`. Verify the owner's words, date, scope and any later changes before relying on them.

If a hit also names `task_hold`, read that card on the same desk before relying on an earlier approval. Cancelling a paused task moves the operator's words from `pause_reason` to `pause_at_cancellation` on the card, without changing the log. `cancelled_at` dates the cancellation, not the original request. Reopening the work clears this record.

An archived card is updated where it is, and the answer says it is still archived (`archived_note`); a status for live work needs `unarchive: true`. `task_update` also moves and renames: `to_track` and `to_slug` move or rename a task (live or archived), refusing a taken target or a name that cannot be a folder and best-effort keeping both `track.md` "## Tasks" tables in sync; `unarchive: true` reopens an archived task into a live folder and restores its row, and `into_task: "<kept task>"` folds a task into the one that keeps the job, as an iteration folder. When the folded task is live, the kept one comes back if it was finished or archived and gets the other's words, date and steps, and `step`, `status`, `next_step` and `return_reason` go to it (`kept_task` is what changed there); `handle` replaces `track` and `slug`. Other updates can go in the same call: the move runs first (a merge last), their answer is `update`, and an error says which half was saved. On a Git desk it refuses a task, or a `track.md` it would edit, with unstaged changes or untracked files (another session may be working there) unless `allow_dirty: true`, and it stages every file it writes, so staged changes read as the current tidy's own work, except text in a `log.md` that Desk did not write, which is refused the same way. A change to a `log.md` that is only in Git's index, and not in the file, is refused even with `allow_dirty: true`, because the move would drop it.

On a Git desk, `unarchive: true` can restore a saved task beside untracked or ignored files and empty folders. Those files stay on disk and out of the commit. A tracked or staged destination, a conflicting file or a link on the restore path blocks the move even with `allow_dirty: true`. Inspect the named path or use `to_slug` to restore under a different name. The task keeps its archived status until you change it.

`track_update` with `rename_to` renames a track instead, rewriting `track:` on every task card under it, live and archived; on a Git desk it refuses a track with unstaged changes or untracked files unless `allow_dirty: true`, and stages the task cards it rewrites. Text in a `log.md` that Desk did not write is refused the same way, even when staged

All 22 tools are wired to real implementations. There is no work-measurement tool either: the factory accounts for each session when it ends and reports each finished job ([local capture](../docs/factory-local-capture.md)). There is no qualitative feedback tool: preview feedback a participant chooses to offer is written as Markdown in their own desk at `_meta/preview-feedback.md`, and the protected store that already holds private records is retained as a [storage primitive](docs/private-feedback.md) with no route from this server. The optional `desk_doctor` input `{"format":"preview"}` returns a [minimal local diagnostic snapshot](../docs/preview-diagnostics.md), not feedback collection or a network report.

### Protect a task folder

Before a tool starts reading files at a fixed path, put them outside the task folder, for example in `<track>/_team/`. For an existing dependency, call `task_update` on the live card before archiving:

```json
{"track":"reports","slug":"publish-data","frontmatter":{"live_readers":["nightly importer","daily report"]}}
```

Pass the full list of reader names. Check that the update reached the branch the readers use. You can still mark the task `done` or `cancelled`. Desk returns `live_readers_note`, which names the readers, instead of `archive_due` on terminal updates and reinspection. `task_archive` still moves the folder or file when asked. Its answer names the readers, including one declared only in Git HEAD, and gives the call that brings the folder back.

In a batch, read each card's `live_readers` first and skip the ones that name a reader. A scheduler outside Desk must do this itself. Desk cannot discover undeclared readers or stop manual moves, task moves or track renames.

Sync before sweeping. Desk checks local Git history and the last fetched branch. An archive's commit records the readers its answer named. If background delivery finds a reader that isn't among them, it leaves the remote folder in place, skips that archive commit and replays the other work. In a worktree, an archive of a folder whose published card has changed stays `archive_pending`: preserve the staged move and reconcile it with the published card before retrying.

If Git cannot list the paths a commit changed, Desk checks once more when it can read the same Git objects. If the paths are still unknown, it keeps the whole batch pending and reports the Git failure.

To retire the dependency, redirect or stop every listed reader. Verify that each works without the old path, then call `task_update` with `{"track":"reports","slug":"publish-data","frontmatter":{"live_readers":[]}}`. Once the update lands, call `task_archive` as usual.

## How consumers wire this up

Desk ships host-specific declarations for hosts with different plugin-root contracts. Both start `mcp/bootstrap.cjs` with whatever `node` the host finds, so Desk never depends on which Node a host or shell puts first on `PATH`. The bootstrap is written in ES5 and runs on Node 8 and later. It lists the Node binaries on `PATH` and under nvm, fnm, Volta, asdf, mise and Homebrew (on Windows: nvm-windows, fnm, Volta, mise and Program Files, and, when none of those holds a usable Node, the folders on the registry's current machine and user PATH, which a process started before a Node install does not have in its own environment), keeps the ones that satisfy `engines.node` in `package.json`, and prefers the newest whose ABI has a shipped runtime pack, so `index.js` never restarts itself. It runs `index.js` in its own process when the running Node is that choice, and otherwise as a child with inherited stdio. When no compatible Node is installed, the bootstrap answers the MCP handshake itself, lists every Desk tool, and answers each call with `{"state":"degraded:node_missing","fix":"<install command for this machine>"}`. The one case it cannot cover is a machine with no `node` executable at all; Desk's setup and `desk_doctor` make sure Node is installed.

`plugin.json` names `.mcp.copilot.json` as the Copilot declaration:

```json
{
  "mcpServers": {
    "desk": {
      "type": "stdio",
      "command": "node",
      "args": ["${COPILOT_PLUGIN_ROOT}/mcp/bootstrap.cjs"],
      "env": {}
    }
  }
}
```

Copilot's native `plugin.json` explicitly selects `.mcp.copilot.json`. Copilot expands `${COPILOT_PLUGIN_ROOT}` to the installed plugin directory before launching the server, so startup is independent of the session working directory. Claude Code explicitly selects `.mcp.claude-codex.json` through its `mcpServers` manifest path (the file keeps its old name so existing launchers that name it keep working). That common payload also remains available to explicit generic/Ouroboros consumers: its inline launcher finds the plugin through `DESK_PLUGIN_ROOT` (set from `${CLAUDE_PLUGIN_ROOT}`) or the working directory and runs the same bootstrap. If it finds neither, it still completes the handshake and reports `degraded:plugin_root_missing`.

There is deliberately no root `.mcp.json`: Agency's legacy acquired-plugin loader would otherwise copy it into additional user MCP configuration alongside the native Copilot plugin. Relocating the common file removes that injection input without changing either payload or trusting USER providers. It does not itself prove native provider enablement, ownership, labels or runtime operation; those require receiving-host qualification. Historical Copilot CLI 1.0.89/1.0.91 trials used the old generic file, not this native-only Copilot layout, and do not qualify the relocated package.

The engine declarations still have to agree. `tests/desk/mcp/__tests__/activation/mcp_declaration_integrity.test.js` fails when their server names, types, commands or entry files drift apart, native references stop resolving, or root `.mcp.json` returns. It reads every MCP declaration under `plugins/*` (including the activation manifest), rejects reserved namespaces (`web`, `functions`, `browser` and others), enforces `^[a-z][a-z0-9-]*$` and the 64-character host function-name limit. Tool lists are resolved by `<plugin>/<server>` before the bare server name, so two plugins may declare the same server name.

Once Node is running, `index.js` never exits before the handshake either. On a Node older than the `engines.node` floor it goes straight to finding a compatible Node (or to diagnostic mode), and any exception before the server starts becomes diagnostic mode with `state: "degraded:startup_exception"`. Diagnostic mode lists the full tool set; tools it cannot run return `{"status":"degraded","code","fix"}`.

## Handshake first, then admission

The process a host starts answers `initialize`, `ping` and `tools/list`, and refuses `server/discover`, which Copilot sends first, as soon as `bootstrap.cjs` and `idle-proxy.cjs` have loaded, before it looks for another Node or starts `index.js`. On a very busy Mac starting `index.js` alone can take longer than the 60 seconds Copilot waits. The tool list comes from `desk-catalog.json`, a copy of the front door's list; after changing a tool, run `tests/desk/mcp/__tests__/runtime/front_door.test.js` with `UPDATE_DESK_CATALOG=1`. The server then starts through the replayed handshake the proxy uses after an idle stop, and gets a `tools/list` from the proxy, which starts admission. If it cannot start, calls get the `degraded:` answer. The server still answers the handshake itself when Desk is hosted, when the idle proxy is off, when this Node is too old for Desk, or when the list cannot be read.

`index.js` answers `initialize` and `tools/list` before it does anything that can fail or take time. Only two things happen before the handshake: the Node version check, and the move to a compatible Node when no shipped runtime pack fits this one (that fix needs stdio the process has not answered yet). Its tool list is always the full set of 22 tools and never changes during a session; `browser-front.cjs` adds `browser_context` and `browser_command`, so the host sees 24.

Nothing blocks the thread that answers the host. Admission starts only after the first `tools/list` reply (or after 1 s when no client asks). Root and activation resolution, the pack inspection and the runtime restore (which can wait up to 30 s on another process's publication lock) run on a worker thread (`src/runtime/admission-worker.js`); Git is asynchronous, and search builds its index in the background. `initialize`, `tools/list`, `ping` and `desk_status` answer within 200 ms whatever admission is doing, including the transition to `ready`: the runtime server is imported one local module per turn of the event loop, background convergence starts on a later turn, and opening the index database is split from the checks after it. The admission worker never loads a native addon: it once loaded `better-sqlite3` and `sqlite-vec` to save the main thread's first load (about 60 to 80 ms), and that crashed the whole server (SIGSEGV on macOS, 0xC0000005 on Windows) when the worker ended before the main thread had loaded the addon itself, in about 1 Copilot session in 3 on a loaded Mac. The main thread now pays that first load at the transition to `ready`. Earlier measurements saw a rare whole-process stall of 236 to 314 ms under heavy load, which delays `ping` as much as `desk_status`, so the bound is normal operation, not a guarantee on a starved machine. `desk_status` joins an attempt that is already running without waiting on it, waits briefly for one it starts, and spends at most 90 ms of its own on the runtime status detail; when that detail is late it serves the last one, marked `cached`.

The runtime status computation's root observation runs in one disposable child process, outside the answering thread. The child loads only the shared inspection modules, not the full runtime. A timer cannot interrupt synchronous filesystem work; moving that work is what preserves the response budget. A process, rather than a native worker thread, also preserves the Windows runtime's native-module safety boundary. Concurrent status calls join the session's one computation. Context replacement, the existing run-age limit, or session shutdown aborts its owned reader; a replacement and shutdown wait for that reader to exit. The parent bounds retirement: 100 ms for disconnect, 100 ms after SIGTERM, then 200 ms to observe exit after SIGKILL. A reader that still has not exited produces `status_reader_not_exited`, with its exact PID; its owned handle is retained and replacement refuses instead of starting another reader. A late result is explicitly cached, not presented as a fresh observation.

Admission runs in the background (`src/runtime/desk-session.js`, `src/runtime/admission.js`): root resolution, the activation config and its `desk_runtime` policy, the runtime restore, the state-branch check, write authority and starting search. Its state is `admitting`, then `ready` or `degraded:<code>`:

- Every data operation revalidates its destination through the existing worker-backed resolver before dispatch. A ready session also schedules or joins this check on `desk_status`, within the unchanged status budget. Unchanged inputs do not reload the runtime, inspect the state branch, or restart search; writes still perform their ordinary branch checks. A late association can replace a guessed fallback only after the new destination, policy and authority have been admitted. Explicit roots and host/session roots keep their precedence. Next, the project folder the host opened (Claude Code's `CLAUDE_PROJECT_DIR`, Copilot's session record) wins when it is itself a desk, on both hosts; then the saved binding and `$DESK`, which outrank a bare launch folder and the home fallbacks, including when the association is invalid. A missing or invalid saved binding refuses instead of falling back, and losing established context is not permission to select a different home-folder guess.
- Admission and data operations share one context boundary. A running operation finishes against its captured destination before admission can replace that destination; another operation waits for revalidation or refuses without dispatch if verification is still pending. Replacement intent must be at least as strong as the established resolver source: losing an association cannot reselect a captured launch folder, another equal-strength folder hint, or a lower-priority default. Stronger verified intent can upgrade an initial guess, and a same-path source change preserves the destination without unnecessary re-admission. Root changes clear the in-memory task focus. Root, activation or person changes invalidate cached status ownership, and late completions from the previous context cannot restore it. During unresolved replacement admission, status reports the current diagnostic rather than stamping old ownership ready. No second registry, task ledger, host hook or global default is involved.
- Same-context detail served while destination verification is pending retains `status_detail_from`, the actual runtime computation's start time, whether the caller just computed it or joined an existing computation. It never stamps cached detail with the caller's time. Without completed same-context proof, `detail_pending` remains true and no cache timestamp is invented. `admission.writes` remains refused until verification settles; a cached status does not bypass the operation's destination or authority gates.
- Every `desk_status` answer, compact or `detail: true` (and `desk_doctor`), carries `runtime`, the serving process's own identity (`plugin.name` and `plugin.version`, `plugin_root`, `source_mirror_path`, `source_mirror_hash`, `loaded`, and `newest_release` when Desk checked for one), read in-process without the search or index probe. `plugin_root` is the folder the tools load from, which is the newest release's copy when Desk runs that. While `detail_pending` is true, `pending` lists exactly which fields are still empty (`activation`, `write_scope`, `sync`, `active_tasks`, `factory`); the compact answer lists the ones it shows, with `waiting_for_hold` for `active_tasks`. An answer whose detail was read before the call says in `notes` when the cards waiting for a hold were read.
- If Agency removes the session plugin while Desk waits for a workspace, `runtime.plugin_manifest: "missing"` can appear alongside the launch version. Check `runtime.loaded` to see whether the tools have loaded. Admission can use a verified release copy even offline. Until a runtime loads and Desk verifies write access, writes stay refused.
- **A running server picks up a newer release without a restart.** A host keeps one Desk server per project folder for days and sends every new chat to it, so the release it loaded at start goes stale.

  On a tool call (at most every 10 minutes; `desk_status` at most every 30 seconds), in the background, the server compares the `release` channel with what it serves; if the channel is newer it fetches that release into a copy, restores its runtime into a new source mirror and, on the next call, swaps its tool implementations to it. A call already running finishes on the code it started with, and the newer runtime builds its own search engine and authority.

  `runtime` reports what is actually serving (`plugin.version`, `plugin_root`, `source_mirror_hash`), `swapped_at` and `from` once it has swapped, and `refresh` (`state` of `checking`, `current`, `ready_to_swap`, `swapped`, `failed` or `not_applicable`, with `latest`, `checked_at` and a plain `reason`).

  A fetch or load that fails keeps the serving runtime and says why in `refresh`. `DESK_RUNTIME_REFRESH=0` turns it off, `DESK_RUNTIME_REFRESH_MINUTES` sets the interval, and a pinned activation is never swapped.

  The boot text the server delivers comes from the serving runtime's own boot script. `desk-web` does the same: its next browser and its tool list come from the newer release's controller, a browser the older one opened stays with it, and `browser_context`'s `runtime` carries the same fields.

  What cannot swap: the hooks, skills and agents Agency reads from the plugin folder it cached when the process started, and the server's own session layer (admission, the front door and the list of tool names), because each is loaded once per process; those refresh when the Copilot app restarts. A server launched before this release has none of this code, so only a restart brings it onto it.
- **The browser has its own process, only once it is used.** `browser_context` and `browser_command` run in `web.cjs`, which `bootstrap.cjs` starts on the first call to either (`browser-front.cjs`).

  Browser calls never reach the Desk server, so an idle stop leaves open browsers alone. If the browser process ends, its waiting calls are answered with what to do and the next call starts a new one.

  When the host closes Desk's input, the process finishes its calls, closes its browsers and leaves. A hosted Desk has no browser tools.
- **An idle server gives its memory back.** A host keeps one Desk server per hosted session for days, and the server (module graph, search index, vectors, watchers) holds 200 to 460 MB. `bootstrap.cjs` runs under `idle-proxy.cjs`, a process of about 50 MB that passes the MCP stream through to `index.js` as a child under whichever Node `bootstrap.cjs` selected.

  After 3 minutes with no message in either direction and no call waiting for its answer, the proxy closes the child's stdin (a clean shutdown) and the child's memory is returned to the system.

  A server that turned a call away because it wasn't ready, or whose call was cancelled or timed out before it ran, is kept until that same call is sent again, or for 30 minutes, so the start isn't thrown away before the retry. Each refused call counts on its own, so another chat's call to the same tool doesn't end it, and the reply says whether the server is kept or replaced.

  A `desk_status` answer during the start keeps it until the start ends, also for up to 30 minutes.

  One asked for with `detail: true` that comes back while its detail is still being worked out keeps it until that work ends, because the next server would have to begin it again. The 3 minutes then start over, so asking again within them gets the detail.

  A call or `desk_status` that finds a step past its limit (10 minutes at first) gets the server replaced instead, as described below, and the new one is kept for the same calls.

  The next message starts a new child, replays the stored `initialize`, `notifications/initialized` and `logging/setLevel`, and delivers the message; the host sees one server throughout. That first call after a release takes about a second longer.

  A `tools/list` that arrives while no server is ready is answered at once with the list the host was last given, because on a busy Mac the new server can take longer than the 60 seconds Copilot waits, and Copilot then drops every Desk tool from that chat. The new server is asked for its own list, and the host is told only if it differs.

  `DESK_MCP_IDLE_MS` sets the idle time in milliseconds, `0` keeps the server running as before.

  If a newer installed copy or a non-current Node fails during startup before answering, the proxy falls back to the bundled copy or compatible current Node without returning an error to `initialize` or `tools/list`.

  If startup still fails before `initialize` or `tools/list` completes (including an asynchronous spawn error), `bootstrap.cjs` answers the buffered handshake with `degraded:bootstrap_failed` or `degraded:node_spawn_failed` so every Desk tool and `desk_status` remain exposed.

  After the handshake, a server that crashes or is killed (for example by a lane testing a new build) is restarted the same way: calls it never answered get a retryable error, a server kept for a refused call starts again by itself once, and three crashes in a row within 10 seconds of starting end the proxy.

  The proxy also carries the task focus across the release over a private Node parent-child channel (not an MCP method): the server answers a snapshot request at idle stop, at any time until it has left (5 seconds at most), and the next server restores it only if the root and write scope match and the card exists, writing nothing.

  The host's messages wait up to 10 seconds for that. After that they go to the same server, which goes on starting, and unless the restore still gets there the focus note says it is unknown. Only a server whose private channel fails during a restore is ended, within 13 seconds.

  The state lives in RAM only, is lost when the proxy or host ends, and an already running proxy does not reload when its child follows a release. `tests/desk/mcp/__tests__/runtime/idle_memory_budget.test.js` pins the idle session under 100 MB.
- **Desk files its own failing calls.** The idle proxy writes down how every tool call ended, one line each (time, tool, ending, milliseconds) in `call-outcomes/<day>.log` in Desk's state folder, kept for 8 days and shared by every session on the computer (`call-outcomes.cjs`). A call fails when it is turned away while Desk starts or is busy, times out, or is lost with its server; one a person stops is not counted. When at least 10 calls in 6 hours fail and they are a third of all calls, or half of one tool's, the proxy starts the `desk-problem` filer with the counts. It needs no working Desk tool and no agent. Every computer files under one fingerprint, at most once in 6 hours. A week after that issue is closed as fixed, a new run of failures opens a new one. A session that holds Desk's pushes starts no filing.
- **Through the idle proxy, `task_update` and `desk_save` always get an answer.** The session answers after 45 seconds, but it can't while it is starting or while Git holds its only thread (a commit hook may take 10 minutes), so the idle proxy answers after 50. After 12 it already answers `saved` for a call whose text is all in its files, because a restarting host gives a running call only about 20. Each call has one file in `late-saves/` in Desk's state folder that only one side can create: the server before its first write, or the proxy when it gives up. That is why `not_saved` stays true. When that folder can't be used, or the server is too old or too busy to say it uses it, the proxy answers `unknown` and holds the same call sent again until the first one's answer comes. A hosted Desk has no proxy, and neither has one started with `DESK_MCP_IDLE_MS=0`, so there slow Git can still delay the answer. See `src/runtime/late-answer.cjs`.
- **The same `task_update` sent again is the same save.** A save has one record in `late-saves/`, named after the desk and the call's arguments (without `expected_hash` and `expected_mtime`) and kept for a day or until a caller has read the save's complete answer. The call sent again waits for that save, returns its answer as `already_saved`, or writes and commits what is missing. When Desk can't tell what landed, it answers `unfinished` or `unknown` with what to check. Once a call has begun to move a card, Desk neither finishes nor judges the move for the same call sent again: later commits can't show whose move they hold. It answers `unfinished` and changes nothing. A call with other fields, or with a card's new name after a rename, is a different call, and its text is added again. That can also happen when the host reconnects while the old server still runs. The same `desk_save` sent again waits for the first and then runs, and refuses a file whose text is neither what it sends nor what was there before. A call that ran out of time while it queued leaves its place to the same call sent again (`inPlace` in `src/runtime/desk-session.js`). See `src/runtime/save-receipt.js` and `src/tools/task-late-save.js`.
- A write that arrives during startup, including after an idle restart, shares its 45-second admission budget between waiting for startup and checking the destination again. It runs once if the desk and write scope still match and the branch permits it. If the destination changes, check `desk_status` before retrying. A cancelled or timed-out wait dispatches nothing.
- An operation that arrives during a status or HEAD admission attempt waits for that attempt, then samples destination inputs again. A resolver reply sampled before the operation arrived is not proof for its dispatch. This fresh check reuses ordinary revalidation and does not repeat unchanged runtime loading or search start.
- A degraded session retries on its own after 1, 2, 5, 10 and 30 s, then every 60 s, and at once on every `desk_status` call and on a change to the checkout's `.git/HEAD`. A fix the agent makes in the session (creating the desk, correcting the activation config, pushing local commits) upgrades the same session to `ready` with no restart.
- `task_focus` reads a card without write authority. It waits up to 2 seconds for the runtime, the root and, in a roster-bound Crew session, the member who owns the card. If the session plugin folder disappears, Desk checks the current roster with the loaded runtime, including after a release swap. If it cannot verify the member, `task_focus` and `turn_end` report the admission problem and how to retry, without looking for the card at the workspace root. You can still clear focus with `{"clear":true}`.
- After 10 minutes in one startup step, a refused call or `desk_status` asks the idle proxy to replace this server: it is stopped as an idle one is, once every call it was given is answered, and a fresh server starts at once over the same host connection, whether or not a message waits. A step that ends before that keeps its server. The first replacement waits 20 minutes and later ones 30, so a slow machine gets to finish. Without the proxy (`DESK_MCP_IDLE_MS=0`) the replies say after a minute in one step to reconnect Desk through the host.
- `desk_status` always answers, with `state`, `code`, `fix`, the latest `repair` and an `admission` block (attempts, next retry, state branch, whether writes are available, exceptions caught after the handshake, and the launcher mode).
- Reads (`desk_search`, `desk_recall`) need the runtime and a root. Until the server's search has started, word search and the newest-first listing read the files directly.
- `desk_doctor` with `reindex: true` waits for the server's search to start.
- Writes (`task_*`, `track_*`, `friction_add`, `lesson_add`, `desk_save`, `note`) need admitted write authority and the checkout on its state branch, re-checked before every write. They never wait for search: the change goes straight to the file and the search's folder watcher picks it up.
- A tool whose needs are not met returns `{"status":"degraded","state","code","fix","blockers","tool"}` with a fix the agent can act on in the session. A tool that throws returns the same shape with `code: "tool_exception"`.
- After the handshake, an uncaught exception or unhandled rejection never ends the process, on every launch path (`node index.js`, `bootstrap.cjs` running `index.js` in its own process or re-running it as a child, and the Claude `.mcp.claude-codex.json` inline launcher): Desk records it, moves to `degraded:runtime_exception`, keeps serving and re-admits on its backoff.

Desk records each state change in its state directory, `$XDG_STATE_HOME/ouroboros-skills/desk` or `~/.local/state/ouroboros-skills/desk`: `last-start.json` holds the latest record of any session (`state`, `code`, `repair`, `fix`, `root`, `pid`), starting with `admitting`, and `last-start/<root key>.json` holds each root's own record, which also starts with `admitting` as soon as the session resolves the root (the key is the first 16 hex digits of the SHA-256 of the root path). `desk_status`'s `admission.last_start` names the root's own record once the root is known. Each repair Desk makes and each failed background update of the desk is appended to `repairs.log`. Tests and embedders pass `stateHome` to `main()` to keep all of this in a temporary folder.

### Search

`desk_search` and `desk_recall` search the current desk and the desks registered through `DESK_REGISTRY` or `~/.config/desk/registry-path`. Use `desks: "current"` or `desks: ["field"]` to narrow either tool. Cite each result by `desk` and `path`. `desks_searched` lists the desks searched and `skipped_desks` explains missing or inaccessible entries. The limit applies to the combined results. Startup names the desks recall covers. A desk's own routing notes cannot grant access to another folder. In a Crew they cover your own desk, `_meta/` and `_shared/`. `desk_search` with a `path` reads that whole file and returns the `hash` that `desk_save` takes as `expected_hash`.

To find a card by its folder name, pass the slug as the whole `query` and use `scope: "all"` to include archived cards. Exact cards come before word matches. A desk whose full-text search timed out stays in `skipped_desks` even if the folder lookup found the card. Search that desk alone to wait for the other matches.

Across desks, a match on more of the query words comes first, with ties ranked by each desk's result order. `newest` still orders by update time. Other desks, Crew workspaces and read-only children search local files in batches and keep one matching section per document in memory. Crew searches and their Git history lookups stay within `desks/<your alias>/`, `_meta/` and `_shared/`. A sibling Crew requires a matching local GitHub identity on its roster. Reads and task focus do not change where you write. Card tools and `desk_save` use the current desk unless you pass `desk` on that call.

When a registered checkout is behind, both tools search the last fetch of `origin/main` and local changes, including uncommitted notes. Neither tool fetches or changes the checkout. The reply names both commits and labels each hit's `source` as `origin/main` or `local`. If both sides changed a file, both can match. With `path`, the local file keeps its `hash` for editing and `fetched` shows the published copy. A fetched-only file has no local edit hash.

`desk_freshness` reports how many commits each Crew or tracked registered checkout is `behind` the last fetch. A `null` count means Desk could not verify the comparison. If the reply says it could only read local files or the comparison is unknown, check the published files before relying on the results.

Search runs inside each Desk server; there is no separate controller process. The exact-word index is one file per desk, `$DESK/.state/desk-index-<version>.sqlite`, that every session shares, so a session holds none of the desk's text in memory. At start the server lists the desk's Markdown, reads only the files whose size or modification time differs from the index, and watches the desk folder for changes. There is no lock to hold or owner to wait for: any session may update the index at any time in short SQLite transactions, doing it twice changes nothing, and a deleted or damaged index is built again from the files. The version in the name is a hash of the code that decides the index's contents, so Desk versions that index differently never share a file; an index no running version has open is removed at start. Meaning-based search uses a small embedding model (Model2Vec `minishlab/potion-base-8M`, about 30 MB, downloaded once at a pinned revision into `$DESK/.state/embedding-model/`) run in plain JavaScript. Section vectors are saved by text hash in `$DESK/.state/desk-vectors.sqlite`, so each text is embedded once and every session on the desk shares them.

- Until the vectors are ready, or when matching by meaning takes more than 20 seconds (less when the call already waited for Desk to start), `desk_recall` answers with exact-word matches and says so; `desk_status` reports `Search is preparing N of M sections…` and then `Search is ready.`
- Older builds kept a search index in `$DESK/.state/desk-index.sqlite`. The server removes it at start when no process has it open, and `desk_status` says how much space that freed.
- Older builds also ran a readiness controller that kept a folder per desk under `~/.cache/ouroboros-skills/desk/readiness`. Each session removes, 30 seconds after it starts, the ones no running process owns that have not changed for an hour.
- Each release runs from its own unpacked copy under `~/.cache/ouroboros-skills/desk/<version>/<target>/<pack>/source-mirror`, about 7.5 MB. Every server marks its copy in `~/.cache/ouroboros-skills/desk/in-use`. At that same moment a session also removes the copies no running process has marked or names and that have been idle for a day, and a pack's folder once its last copy is gone. Copies from releases that made no marks go only while no such server could be running. On Windows nothing is removed.

### The state branch

A host that keeps the desk on one branch passes `--state-branch <name>` (or sets `desk.state_branch` in the activation config). Desk then checks the checkout that holds the desk root. It runs `git switch --no-guess <name>` only when all of these hold: no tracked change, no merge, cherry-pick, revert, bisect or rebase in progress, no `index.lock`, no local-only commits (HEAD is on a remote branch, or the branch equals its upstream), the local state branch exists, and HEAD has not moved since the check. It never fetches or resets, and `git switch` keeps untracked files.

- **During the session's first admission attempt only**, whatever that attempt ends in, a detached HEAD, and a branch that equals its upstream, are switched back automatically. Desk reports `repaired: detached HEAD → main (was <sha>)` in `desk_status`, `last-start.json` and `repairs.log`.
- **After that attempt**, Desk never switches on its own, even in a session that never reached `ready`. When HEAD is off the state branch (a person's deliberate `git switch`, or a blocker the first attempt found and the agent then cleared), writes go read-only with a fix that names `desk_doctor {"repair":"switch_state_branch"}`; switching back restores `ready`. The `.git/HEAD` watch only re-runs the checks.
- A branch with no upstream whose commits are all on a remote branch is safe but may be in use on purpose, so the agent asks for it with the same doctor repair.
- Anything else (tracked changes, an operation in progress, local-only commits) stays as it is, with the blockers and the fix.

### Starting Desk refuse-but-connect (for launchers)

A launcher that found a problem it cannot fix still starts Desk connected: `--degraded <code> [--degraded-reason <text>]`. Desk completes the handshake, lists every tool and reports `state: "degraded:<code>"` with the reason and a fix.

- **Read-only codes** keep reads and refuse writes: `crew_state_unavailable`, `crew_state_not_main`, `repository_mismatch`, `authority_invalid`, `identity_unavailable`, `identity_not_emu`, `identity_unregistered` and `identity_ambiguous`. Pass `--root` and `--person` when known. A `crew_state_*` code together with `--state-branch <name>` hands the checkout to Desk's own state-branch check, which can repair it and upgrade the session in place.
- **Every other code** (for example `lifecycle_conflict`, `dependency_*`, `snapshot_*`, `registry_malformed`) is an integrity failure: Desk does no admission and refuses every data tool; `desk_status` and `desk_doctor` answer. A code that is not lowercase `a-z0-9_` is reported as `launcher_refused`.
- The launcher's condition is re-checked only when the host reconnects the Desk MCP server, and the fix says so.

An activation config (`--activation-config <path>`, `$DESK_ACTIVATION_CONFIG`, or Claude's saved binding) carries the normalized manifest `desk_runtime` policy.

`desk_runtime.semantic` turns meaning-based search on or off. `background` (and `required`, which behaves the same) loads the model and embeds the desk in the background; `unsupported` leaves exact-word search only. Admission never waits for search: reads and writes are available as soon as the session is `ready`.

## Generic stdio MCP launch

Generic stdio hosts can launch Desk as an MCP-only server, but generic stdio does not activate `worker` and does not resolve plugin dependencies for Work Suite.

Bind the root explicitly:

```sh
DESK=~/desk
node /path/to/plugins/desk/mcp/index.js --root "$DESK"
```

If the host cannot pass environment variables, pass the same concrete path directly:

```sh
node /path/to/plugins/desk/mcp/index.js --root ~/desk
```

This path provides MCP tools only; there is no worker activation, default agent preamble, or plugin dependency closure.

## Dependencies

- `@modelcontextprotocol/sdk` — MCP server framework
- `gray-matter` — YAML frontmatter parser
- `node:sqlite` (Node built-in) — local SQLite for the search index and vector cache

All npm dependencies are pure JavaScript with no native addons. Healthy plugin activation restores the committed universal runtime pack (`any-any-node-any`) into a writable cache on any OS, CPU architecture, and Node version `>=22.18.0`.

Desk validates the committed runtime support matrix before loading production dependencies. If the host's Node version is below the engines floor (`>=22.18.0`) or unsupported, Desk searches only bounded local Node locations (the active executable, `PATH`, and standard NVM, Volta, asdf, and mise locations) and performs at most one guarded stdio-preserving handoff to a compatible runtime. It never installs, downloads, or reaches the network during startup. If no healthy local path exists, a dependency-free diagnostic MCP remains live with `desk_status` and `desk_doctor`; all mutation tools fail closed with the same diagnosis and offline remediation instead of crashing the host. A missing or corrupt pack for a supported Node is found during admission instead, after the handshake, and is retried in place.

Diagnostic responses retain `status: "degraded"`, `mode: "diagnostic"`, the precise reason and runtime context, and a nonempty `remediation` list. The failed activation attempt remains visible as `activation_status: "terminal"` with its phase, code, expected/observed evidence, and `retryable: false`; this does not mean the diagnostic server has stopped. Remediation names the in-session step (call `desk_status` after the fix); only a different Node needs the host to reconnect the Desk MCP server. `automatic_actions` is empty when no further automatic recovery is performed.

Common startup routes writes from the admitted authority, not the raw CLI argument. In a Crew workspace with no authority provider, the person comes from `--person`, then `DESK_PERSON`, then the roster row whose `identity` is the GitHub login the session acts as (the logins signed in to gh, read from gh's `hosts.yml` with no network call; gh's active account first; GitHub is asked once per process only when it and another signed-in account are on the roster, the same push-access choice `crew.js` makes, or when gh lists none; Windows variable names such as `APPDATA` are matched without regard to case). `desk_status` reports it as `write_scope.person` with `write_scope.source` (`launch-argument`, `env:DESK_PERSON` or `crew-roster`), and the boot script prints the same. A workspace counts only with `_meta/crew.json` or a roster, so a personal desk with a track folder named `desks` is unchanged. With no match, a match on two roster rows, or several roster accounts signed in with the active one not among them, the workspace stays readable and every write is refused as `degraded:crew_member_unknown`, with one message that says to join with `crew:join-crew` or sign in to gh as the member's account; `desk_status` checks again. Workspace authority requires no `--person`; person authority uses the admitted person's identity, including a provider-derived identity when the argument is absent. A conflicting `--person`, missing authority, or unenforceable person identity is refused as `degraded:authority_invalid`: reads stay available and every write is refused. This applies to direct launches as well as host adapters.

### Developer notes

Direct development checkouts can still run `npm install` when intentionally working on the MCP package.

Meaning-based search needs no setup. The model's two files (about 30 MB) are downloaded once, at a pinned revision with pinned SHA-256 hashes, into `$DESK/.state/embedding-model/`. A download that stops early, because the server went idle or the connection broke, keeps what it has as a `.paused` file there, and the next server asks only for the rest. A file is used only once the whole of it matches its hash. Without a network on the first run, `desk_status` says the model could not load, exact-word search keeps working, and Desk tries again a minute later at the next desk change. Ollama and the `DESK_EMBED_*` / `OLLAMA_*` settings are no longer used.

## Redaction ledger

The plugin's `artifacts/tombstones/tombstones.jsonl` lists documents, by path and content hash, that search must never index. Section embeddings are derivative data and may carry privacy risk, so they stay in the desk's `.state/` folder, out of Git. Vector packs, index snapshots and their publication policy were removed; `docs/roadmap/search.md` lists them with the other removed search capabilities.

## Tests

Publishing a workspace candidate does not close other `desk/publish/*` pull requests or delete their branches. Independent Desk roots may publish unrelated changes. Recorded-save settlement closes duplicates only after verifying their content on actual upstream, and records the evidence while clearing the local waiting receipt.

Workspace PR publication reads `.desk/publication.json` from the published target and waits for its required checks, the base branch's required checks, and every other reported check on the exact candidate head. Only then does it attach the merge relay's label and request an exact-head merge. It does not call `gh pr merge --auto`: that command can merge immediately when GitHub's own checks do not enforce the published policy.

Checks that outlast the qualification timeout remain recorded and unlabelled. The background push worker retries pending-check qualification beyond its network retry budget; failed checks, unreadable policy/rules, authentication failures and changed or closed PRs still stop with the recorded diagnostic. A relay that merges the qualified PR concurrently is accepted only after rereading its exact identity and proving the candidate is on the actual upstream.

```sh
npm test
```

Boots the server with temp roots, asserts the tool surface registers, and exercises the real tool bodies via the dispatcher and fixture desks.

The tests live in [`tests/desk/mcp/__tests__`](../../../tests/desk/mcp/__tests__/), outside the plugin folder, so hosts that install or refresh Desk never download them. `tests/desk/mcp` mirrors this folder, and the test setup links `tests/desk/mcp/node_modules` to this folder's installed `node_modules` so the tests' package imports resolve. Run `npm ci` here first.

The browser tests use a fake legacy CLI and owned native-wire/API fixtures. `DESK_BROWSER_SOURCE_ONLY=1` disables native browsers, detached fake daemons and process-table integration for source-only validation. `DESK_BROWSER_REAL=1` optionally qualifies only the fresh legacy path with a real Edge/Chrome and installs its driver; it does not qualify authenticated copies. The old signed-copy test depended on the real user's keychain/home and arbitrary eval, so it is no longer an acceptance path. Authenticated native/cookie qualification requires a separately scoped isolated credential backend, never a real profile or personal keychain.

On macOS, run native browser tests only on a disposable GitHub-hosted runner. Keep the app’s temporary `HOME` separate from the browser’s normal `HOME` and temporary profile. Source-only mode also takes precedence over `DESK_TEST_PLAYWRIGHT_CORE`.

CI installs the same test-only package. It is not a runtime dependency or browser download. `DESK_TEST_MAINTAINED_CLI_DIR` remains an explicit override for an admitted input; full-source and bounded-region hashes reject unknown input instead of borrowing a user cache.

Every test process in the coverage gate runs with `HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `XDG_RUNTIME_DIR` in one temporary folder per run (`tests/desk/mcp/__tests__/_isolated_env.mjs`, which the gate preloads and `_temp_roots.js` imports), so no test reaches the real `~/.cache` or `~/.local/state`. `npm test` preloads it too. To run tests directly with the same setup, preload it from this folder: `node --import ../../../tests/desk/mcp/__tests__/_isolated_env.mjs --test <files>`. (`package.json` is part of the published artifacts' source scope, so changing its `test` script meant re-anchoring the vector pack and snapshot manifests; their payloads are unchanged.) A write under the real home, outside the OS temp folder and this checkout, fails the test that made it; `test_isolation.test.js` guards the setup.

Run the same changed-production coverage gate used by CI with Node 22 or later:

```sh
npm run test:coverage
```

The gate itself is a build tool outside the shipped plugin, in [`tools/desk-build`](../../../tools/desk-build) with the support matrix and Copilot bundle generators; this package's scripts run it. It runs the maintained tests through pinned `nyc` and `@istanbuljs/esm-loader-hook` development dependencies, then reads their JSON report. Statements are AST-instrumented units, not a copy of line coverage. The existing per-file thresholds and documented exclusions remain authoritative; the producer does not impose a separate global threshold. The pinned `test-exclude` override is covered by selector and real ESM/CommonJS execution fixtures. Source roots are canonicalized before instrumentation, and owned temporary reports are removed after evaluation. A nested invocation is refused with a failure status rather than reported as an unmeasured pass.

CI runs the same gate as parallel shards, because the instrumented suite runs its files one at a time and took about 17 minutes as one job. Each shard job runs `npm run test:coverage -- --shard <index>/<total> --output <dir>`: its share of the test files, still one at a time under the same instrumentation, keeping the raw coverage, each file's duration and a manifest. The `desk MCP test suite` job then runs `npm run test:coverage -- --merge <dir>` over all the shards. It refuses the result unless every shard of the split is present once and passed, every shard measured the same changed files, and together they ran exactly the test files of one whole-suite run. It then reports their combined raw coverage and applies the same per-file thresholds once. [`tools/desk-build/config/coverage-shards.json`](../../../tools/desk-build/config/coverage-shards.json) holds each test file's expected seconds from a CI run. It balances the shards and decides which long files run in parts across several of them ([how](../../../docs/ci.md)); a file it does not list still runs.
