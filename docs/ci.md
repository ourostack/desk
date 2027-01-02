# CI, releases and red main

The aim is under 10 minutes from opening a pull request to the release. The Windows suite starts last on pull requests (below); only macOS waits until after the merge. The workflows in `.github/workflows/` are the list of checks; `CI gate` knows which jobs a pull request may skip, so a skipped job never passes it by accident. Main requires `CI gate`, `Windows suite`, `Validate skills`, `Claude Code plugin load` and `ax-xray` (the Ouro AX X-ray and action claims, which fail when a must claim does not hold), and merges on green with auto-merge (no merge queue). Main does not require branches to be up to date: with a 6 minute run that would make every busy hour a queue of rebases.

Only a change to nothing but `docs/`, `SETUP.md` or `LICENSE` may skip all but Quick checks and the skill checks. The root `README.md` is not on that list, because a test reads it. `windows_suite_shards.test.js` keeps the list the same in Quick checks, the Windows suite and `main-tests.yml`.

Changes under `evals/offline/__tests__/`, including helper changes and deletions, select the offline suite and CLI contract in the coverage shards. Unlike the separate offline job, the shards supply the home-write guard and file timings. `node scripts/test-skill-evals.cjs` still runs the whole contract locally and in Validate skills. Coverage runs its contracts, receipts and workspaces groups separately through `evals/offline/__tests__/skill-evals/`, so each has its own timing. Tests and helpers select the suite without becoming production coverage targets. If Git cannot list changed paths, the gate stops rather than treating the change as empty.

**The Windows suite starts when a pull request can merge.** It takes a machine for each of its shards, so it waits until every check that runs only on Ubuntu passed and the pull request isn't a draft; marking a draft ready starts it.

Every pull request still passes the whole suite before it merges. On a draft the required `Windows suite` check is missing, which blocks the merge, and after one of those jobs fails it fails and says so.

In the day before the change (27 to 28 December 2026), 155 of 446 commits failed on Linux while their Windows tests ran anyway (#4067).

To see Windows results on a draft, dispatch `desk-windows-suite.yml` on the branch.

**Every job in a chain waits for its own runner, so gathering jobs are kept few.**

`Quick checks` counts a pull request's Windows shards, because a job that only counted them waited 10 minutes for its runner in [one run on 31 December 2026](https://github.com/ourostack/desk/actions/runs/52981642312).

The combined coverage result stays in front of the Windows suite although it waited 17: it was the only coverage job to fail in 13 of 60 failed pull request runs on 30 December, and the 6 of those that weren't drafts would each have started a Windows suite for nothing (#4585).

On a pull request the required `Windows suite` job runs the suite's verdict itself; the called workflow's verdict job runs only on main and on a dispatch.

A cancelled pull request run also takes no runner for `CI gate` or `Windows suite`. A new push can't start until the run it replaces has finished, and those two jobs, queuing for runners with `always()`, held new runs back for 9 to 14 minutes in three cases on 31 December 2026 (#4585).

With `!cancelled()`, GitHub records both as `cancelled`, not `skipped` (seen on #4591), so a cancelled run never passes a required check. Don't give a job that runs on pull requests a job-level `always()`: use `!cancelled()`, and keep it running outside pull requests where main or a dispatch needs its result.

**Keep the pull request under 10 minutes.** Waiting for those jobs adds about 6 minutes to a pull request that passes, which can put it over the limit. The longest of the coverage shards and the Windows shards sets each part's time.

Both counts come from the measured test times, so nobody types a number: `Quick checks` counts the coverage shards from `coverage-shards.json` and the Windows shards from `suite-durations.json`; on main and on a dispatch the Windows suite's first job counts its own. Each planner makes the fewest groups it can that fit 3.5 minutes of tests per group.

A check that must run on a pull request never moves off it; make it faster.

One slow run only warns: `Windows suite` names any file that took 450 of its 1,600 seconds. The slowest machine seen took more than six times as long, so the file timeout must allow eight times the usual time of the longest file.

A Windows shard run that finds a file twice as slow or fast as its weight in `suite-durations.json` (and 20 seconds off) prints a `::warning::` naming it; refresh the table then.

**Two coverage shards share a Linux machine on a pull request**, so they share checkout and installation, each still running its files one at a time. The shard plan and the coverage gate stay the same.

Four shared one for a few hours on 2 January 2027. They took 1.3 to 1.5 times their planned time, one that was still working passed its nine-minute limit, and a test with a one-second limit failed twice (#5029). In all, 3 of 9 full runs had a failed shard, against 3 of 25 with a machine each.

The stuck-shard watchdog waits 14 minutes, because its job is to end a shard that hangs, not a slow one. Each shard has its own process group, raw coverage, timings and diagnostics. A failed or stuck shard fails the machine, while the others finish and hand their results to the gate.

Main does the same, except in its timing runs (below). No test moved from the pull request to main. The 47-shard plan asks for 24 machines instead of 47 ([ourostack/.github#922](https://github.com/ourostack/.github/issues/922)).

**Windows pull requests share setup across up to four groups per machine** ([four CPUs on a public runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#standard-github-hosted-runners-for-public-repositories)). The groups run in parallel. Each still runs one file at a time in its own process and temporary home.

The groups with browser close and workspace repair checks run alone so other groups cannot start processes during their PID checks (#4901, #4908).

Main gives each Windows group its own machine in every run. From 10:52 to 13:55 UTC on 2 January 2027 they shared there too, and four of the first five main runs failed on Windows on their first try, in tests that meet a busy file or a process number used again (#4966, #4965). Of nine runs that day with a machine each, eight passed. A red main holds every release, so there the extra machines are worth it.

`Windows suite` still requires every file once before merge.

To measure [#4067](https://github.com/ourostack/desk/issues/4067), count a full day's `desk MCP tests` pull request runs, including all attempts, failures and cancellations. Sum each Windows job from its first setup step to completion, including the four jobs outside the suite. Exclude queue time and jobs that never started. Divide by the number of pull requests merged in the same period.

Fewer jobs alone don't prove a saving: competing for CPU and disk can make each one take longer.

**Refresh the timings.** `suite-durations-refresh.yml` runs every six hours and on dispatch, because a new test file counts as the default few seconds until then, and an existing one can grow by minutes in a day. One file planned at 25 seconds took over 190 by the next day, and its coverage shard ran out of its seven minutes at the time (#4907).

One main run in six hours is a timing run: each group gets a machine to itself, so a file's time is measured without company, and the run keeps an artifact named `main-timing-run` ([the turn script](../.github/scripts/main-turn.mjs) decides). The others share machines and ask for 177 machines for these groups, because only Linux shares there, and a timing run asks for 200 (2 January 2027).

The refresh takes the median per-file time of each suite's last two successful timing runs, using each shard's latest attempt per run and adding up a long coverage file's parts.

A weight moving by at least 2 seconds and 25%, a file added or removed, or a file crossing its limit in either direction triggers an update.

The workflow pushes `suite-durations-refresh`, opens or updates one pull request and turns on auto-merge (squash). The pull request is opened with the workflow token, so its runs start held as `action_required`; the workflow approves them (checks from a `workflow_dispatch` on the branch do not count toward the merge requirement, as #1959 showed). The merge starts the usual main runs.

**Long coverage files run in parts.** A `.test.js` or `.test.mjs` file whose weight is above 105 seconds, half a shard's target, is planned as parts such as `work_ready.test.js#1of2`, usually in different shards. Each part runs the whole file but registers only its share of the top-level tests, dealt out in order, so every test runs once; the merge refuses the result if a part is missing. Keep top-level tests independent of each other, because an earlier one may run in another shard. One long top-level test can't be divided, so split or speed up a single test that takes minutes. The code is in `suite-shards.mjs` (`inParts`) and `tools/desk-build/coverage/file-part.mjs`.

**Split files that exceed the budget.** Windows files and the coverage run's `.cjs` contract groups always run whole. `windows_suite_shards.test.js` and `coverage_shards.test.js` reject weights above 200 seconds on Windows (1,600 divided by eight) or 210 seconds for those groups. For a higher median the refresh uses that limit for planning, records the measurement in `overLimit` and updates the other weights normally. The run summary and one issue, **Split test files that exceed the shard time budget**, list the files to speed up or split, even when no timing pull request is needed. Check the replacement files in the Windows shard's `results.json` or the coverage shard's `timings.json`. The refresh closes the issue when none remain.

Keep a family's cases together in its helper. Run all its numbered files, for example `only=^runtime/launch_part[0-9]+\.test\.js$` for the single-job launch group.

Give every new grouping fresh paths so old times don't enter its medians. When redistributing an existing group, include the new count in each name (`archive_retry_after_log_part1of12.test.js` and so on).

The initial #4740 weights divide each group's [refresh total](https://github.com/ourostack/desk/actions/runs/53102742883) by its cases' share of local test time, accounting for Windows skips.

`crew/workspace_adoption_more` and `tools/task_update_worktree_publish` use the [later four-run medians](https://github.com/ourostack/desk/issues/4740#issuecomment-8279592445) the same way. These weights are estimates, not measurements of the new parts.

**macOS checks run on `main` after the merge, never on a pull request** (the `macos-checks` job is skipped for `pull_request`, and `CI gate` requires it only on other events); a red run opens a `main is red` issue. The reason: **the standard macOS pool queues** (5 at once on a standard plan, shared by the whole account). Measured over the last 30 merged pull requests (2026-11-18), the Windows shards set an 8 minute floor, and every pull request that took longer than 12 minutes without a new push was waiting for a macOS slot, up to 43 minutes. So the native macOS checks (ACL and marker identity, the real browser, Crew member binding) share one job, `macOS checks`, and a new macOS check is a step there, never a job of its own. **When the Mac pool queues, stay on `macos-latest` and wait.** The larger macOS runners (`macos-latest-large`, `macos-latest-xlarge`) are [billed by the minute, even in a public repository](https://docs.github.com/en/billing/concepts/product-billing/github-actions), and nobody has approved paying for them here. This page used to suggest trying them. On 29 and 31 December 2026 two test branches did: $2.96 for 29 minutes, and one job still waited 15 minutes for a machine.

**Main test runs.** [Main tests](../.github/workflows/main-tests.yml) runs both full suites on one `main` commit, at most once every 30 minutes, so `main` starts at most about 48 full runs a day however many merges land (#4058).

Every push makes a `Main tests` run whose first attempt skips every job: it shows grey, uses no machine and proves nothing.

The push also queues for a turn in [Main test turn](../.github/workflows/main-turn.yml). After a quiet half hour the turn comes at once; otherwise one cheap Linux job waits out the 30 minutes. [The turn script](../.github/scripts/main-turn.mjs) then re-runs the newest merge's `Main tests` run, and that second attempt tests everything since the last start.

A turn replaced by a newer push shows as cancelled in the Actions list but not on `main`’s commit: the queue is on the workflow, so it is cancelled before it has a job (#4055). A run whose suites have started always finishes, beside any newer one.

When the turn can't be worked out, the workflow starts its own commit's tests without waiting for the 30 minutes, and fails if it can't. To test a merge by itself, re-run its skipped `Main tests` run: it starts at once. A fix for a red `main` can wait up to 30 minutes for its turn.

The coverage gate and the skill-evaluation request compare with the last commit tested before, so they see every merge in the run. A dispatch of one suite still runs that suite alone.

**When GitHub doesn't start the tests.** A `Main tests` run can end as `startup_failure` without having run a job (#4956). It says nothing about the code, so the release gate and the release's push read it like a cancelled run: a neighbouring run that finished decides, and a real failure still holds the release. The turn that started it starts it once more. If that fails too, the turn logs an error, and the commit still counts as untested, so the next merge's turn covers it. Without a next merge, re-run it by hand: `gh run rerun <run>`.

**Main and its releases have their own line for machines.** GitHub keeps one line per repository and runner name, oldest first. That is measured, not documented ([ourostack/.github#922](https://github.com/ourostack/.github/issues/922)). Under `ubuntu-latest` and `windows-latest` a run on `main` waited behind every pull request job already there: on 2 January 2027 one had been queued for 50 minutes. So main's two test suites ask for `ubuntu-26.04` and `windows-2025`, [the same images](https://github.com/actions/runner-images#available-images) under names no pull request job here uses. When GitHub moves a `-latest` name to a newer image, move these with it. A release has several short jobs in a row, so it asks for `ubuntu-24.04`, as do main's turn and the rerun of a lost machine: they don't wait behind main's tests either. So do the three jobs that only add up a pull request's results (`desk MCP test suite`, `CI gate` and `Windows suite`): they take under a minute, and on 2 January 2027 one waited 23 minutes behind other pull requests' tests.

Quick checks, the copy of the code, the skill checks and the X-ray ask for it too. They take at most four minutes, and every test waits for Quick checks. So a pull request stands in the tests' line once, where it stood there four times: for Quick checks, the tests, their combined result and the closing checks.

**Qualify the affected native platforms on the actual candidate.** The Windows legs run on the pull request, so confirm the affected test files ran and passed there; the macOS checks run only on `main` after the merge (above), so for a macOS-specific change read `macOS checks` in the first `Main tests` run that started on or after your merge. If integration changes the candidate, the new push reruns the pull request's legs. For bounded Windows evidence on a branch, dispatch with an `only` regular expression, for example `gh workflow run desk-windows-suite.yml --ref <branch> -f 'only=^runtime/pr_publication\.test\.js$'`. A partial run qualifies only its selected tests.

For all sync delivery cases use `only=^runtime/sync_deliver_[a-z0-9_]+\.test\.js$`, including the numbered parts. Publication, recovery, replay and worker tests run in separate files because the combined file hit the ten-minute limit even with all 139 cases passing (#3638). Each group has a new path so the four-run refresh never mixes its times with the combined file's. The initial weights divide the measured Windows and coverage totals in proportion to each group's share of the [coverage TAP timings](https://github.com/ourostack/desk/actions/runs/51989092723/job/160743093505); they are estimates until the first per-file refresh.

**Follow a slow Windows job by file, not shard number** (#4710). Read the `ok` lines in each job log for the files and their times. Count from the first setup step to job completion; the wait from job creation to that step is separate. When the plan changes, follow the files and all their parts into the new jobs. A new shard count is not a passing result: check the newest successful pull request run per branch in the last 14 days, 10 to 20 samples per job, with none reaching 600 seconds.

**Read a cancelled Windows shard from its progress.** `run-suite-files.mjs` replaces `results.json` atomically as each file starts and finishes (`complete: false`, `expectedFiles`, and `runningFiles` naming each active file and its start time; `running` keeps the first for older readers) and writes `complete: true` only after the last file; `run-as-standard-user.ps1` prints the shard's output to the job log while it runs.

When the job limit cancels a shard and the keep-results steps then run and publish successfully, the shard's finished files are uploaded and the aggregate `Windows suite` names the files still running instead of reporting every file missing; cancellation, transport or cleanup time can still prevent that.

Shard 23/26 on #2011 (run 46252583118) did not report this way: the job ended 30 minutes after it started (the 25-minute limit plus the cancellation grace), no step after the test step ran, GitHub kept no log for any step, and the aggregate had 25 of 26 reports. Why is unobserved: a runner that stopped answering, a stuck suite that ignored the cancel, and a failure to deliver the reports all fit, and the other shards took about 5 minutes.

The workflow is unchanged: a shorter step limit was considered and left out, because it would shrink the time a slow shard may take (the file limit test requires a job to outlast two file limits) without evidence that it would restore reporting.

The limits are now 1,600 seconds for a file and 60 minutes for the job, and a cancelled shard stays red. If this recurs, read the aggregate's missing shard against the step timings first.

Original #1930 (job 140867971783, shard 20/26 on #1929) ran its test step 20.5 minutes after a 4-minute setup (other shards: about 30 seconds) and left no file-level evidence, so whether it was a slow runner, two files at their limit or one hung file was not observable.

`run-as-standard-user.ps1` now stops the standard-user process tree and any remaining `deskstd` processes in its `finally` block before exiting, so a cancelled step leaves no orphaned `cmd`, `node` or `conhost` processes running during artifact upload.

`run-suite-files.mjs`
validates Windows descendant lineage by `CreationDate` while excluding its own ancestor chain,
terminates validated PIDs directly with `taskkill /F /PID` (skipping dead `child.pid` values and falling back to `/T` only when the process listing fails on a live child),
and settles a timed-out child after a short grace period when a detached grandchild keeps stdio open, keeping that file red without stalling later files.

**Read an interrupted Linux or Windows black-box run.** On [cancellation](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation), the [workflow](../.github/workflows/desk-mcp-tests.yml) allows up to one minute for the progress upload. A hard stop, lost runner or failed upload can leave no artifact.

If available, open `blackbox-progress.jsonl` in `blackbox-Linux-progress-attempt-<run_attempt>` or `blackbox-Windows-progress-attempt-<run_attempt>`. Compare the job start with the timestamps of earlier stages and repeats.

Pair `check_start` and `check_end` by host, repeat and check. An unmatched start names the last check seen running. An end records no verdict.

Ignore an incomplete final line; `truncated` marks the 512-line limit. [Job 159016851369](https://github.com/ourostack/desk/actions/runs/51458229047/job/159016851369) left no Linux log or results, so the timeout alone cannot tell us whether the tester or runner stalled (#3173).

In [the Windows timeout](https://github.com/ourostack/desk/actions/runs/51543625515/job/159298563502) in [#3239](https://github.com/ourostack/desk/issues/3239), the first repeat took 10 minutes 48 seconds. By the time Claude started repeat two, the job had used 11 minutes 51 seconds of its 15 minutes. On [the next commit](https://github.com/ourostack/desk/actions/runs/51544396452/job/159301113671), the first repeat took 3 minutes 40 seconds. The cancelled job’s last logged check had already finished. No Windows report identified what was running at cancellation.

**Find a slow Copilot hook.** In `blackbox-Windows` or `blackbox-Linux`, read `skill_intake_hooks` in the [tester’s](../tests/blackbox/run.mjs) JSON, including on failure. For each repeat, `normal` records both the matching skill and another skill.

`hook` counts from zero in the [postToolUse manifest](../plugins/desk/hooks/copilot-hooks.json); hook 0 supplies intake guidance. Rows with `applies: false` time commands that don't match the skill tool and don't count against it.

For matching hooks, compare the time from shell launch to close (`ms`) with `limitMs`. A late exit (`overBudget`) fails even if the tester never had to kill the process (`timedOut`).

The whole check includes search probes. In [#3205](https://github.com/ourostack/desk/issues/3205), the [old check](https://github.com/ourostack/desk/blob/0117a9d35f2a079ae98b0c61c75ca385db816b8e/tests/blackbox/run.mjs#L482-L487) stopped after the matching event when hook 0 was late, so the failed total covered only that event.

Compare the matching intake hook in the same session immediately after adding a synthetic note and requesting `reindex`, then with the same note fully indexed (`idle`). `before` and `after` give [ready and total sections](../plugins/desk/mcp/src/search/engine.js) from the server around each invocation. A rise in ready sections at a fixed total shows progress between observations. It does not measure CPU use or establish why a hook was slow. The controls require progress followed by a fully ready index with the same total in all four observations of that repeat. `null` means unknown and cannot establish a pair.

**Read a factory access-rule refusal in the Windows shard summary.** A long child command can push the error past the job log’s cutoff (#3034). The [runner](../.github/scripts/run-suite-files.mjs) reads the refusal before shortening the output. The summary and log show the affected file or marker when recognized, including whether it was staged, and the known reason and code. The shard’s `results.json` also keeps the source positions under `failures`. The runner replaces the refusal’s raw diagnostic block even if a timeout interrupted it, keeping private paths, account IDs and command text out of the excerpts while preserving other failures. An unfamiliar refusal says `unknown reason`.

**Keep archive evidence separate.** Windows archive-handoff receipts use `windows-archive-race-observations.json`; finite identity-bridge observations use `windows-archive-identity-observations.json`, so a later identity fixture cannot overwrite the handoff's failed capture or actor receipts. The actor-receipt control test (`archive_handoff_receipts.test.js`) writes its own receipts, `phaseTimings` included, to `windows-archive-receipt-control-observations.json` (it used to write them to a per-run temp folder the workflow never uploaded, so the failing run in #1985 kept none). The same per-shard, per-attempt archive artifact retains any of these files when present; control receipts are not qualification evidence. Identity observations are not proof of the handoff's native stages or a passing archive.

**Keep every coverage-shard attempt.** Each machine uploads `desk-coverage-machine-<zero-based index>-attempt-<run_attempt>`, holding one `desk-coverage-shard-<index>-attempt-<run_attempt>` folder per shard (and `-retry` if the primary upload failed), so rerunning failed jobs never replaces a failed attempt's artifact or its `status-request-diagnostics.jsonl` (the 770 ms status failure in #2029 lost its receipt to a fixed-name overwrite). The merge reads only the newest attempt directory of each shard (a `-retry` upload holds the same folders as the primary one of its attempt), and that one must hold a valid `shard.json` that agrees with its directory name; a newer attempt that failed, or left no manifest, fails the merge rather than falling back to an older pass. Older attempts are kept, never combined, and a damaged old one is not read. This is evidence retention, not a repair of the status delay's cause (#1435).

**Find a slow offline controller failure case.** When `timings.json` points to `controller-failures.test.mjs`, read `controller-failures.jsonl` in the same shard artifact.

The worker appends to `DESK_CONTROLLER_FAILURES_OUTPUT` in the checkout; the workflow copies it into the shard after the runner exits, even on failure.

For each variant’s `setup` and `run`, compare `elapsedMs` with the time spent reading and hashing the synthetic runtime (`runtimeMs`, `reads`, `runtimeBytes`). These totals restart each phase.

Use the `end` row or, after interruption, the last complete row. `end` records timing, not a pass. Repeatedly hashing the host Node executable dominated a local reproduction, but the original shard recorded no phase timings (#3497).

**Upload retries use a `-retry` name and bound the primary step.** When `actions/upload-artifact@v4` creates an artifact and then fails during `FinalizeArtifact`, the unfinalized name stays reserved on the run while staying invisible to `ListArtifacts`, so retrying the same name with `overwrite: true` fails immediately with `409 Conflict` (#2553, run 49042044847). Each retry step therefore uploads under `<primary-name>-retry` without `overwrite: true`, and workflow-level primary upload steps set `timeout-minutes: 2` so a stuck finalizer hands off to the retry before hitting the job limit (#2552, run 49042044735).

**Download retries clean the target directory before retrying.** A transient `GetSignedArtifactURL` reset (`ECONNRESET`) in `actions/download-artifact@v4` can fail a job after downloading only part of its artifacts (#2595, run 49091819513). Required workflow downloads (`desk-windows-suite.yml`, `desk-mcp-tests.yml`, and `desk-release.yml`) bound the primary step to `timeout-minutes: 2` with `continue-on-error: true`, remove the partial target directory on failure (`rm -rf`), and retry once with `timeout-minutes: 3` without `continue-on-error` so a second failure fails the job.

**Read early actor failures from their own receipts.** The [handoff collector](../tests/desk/mcp/__tests__/tools/archive_handoff_qualification_child.mjs) retains each child's existing bounded `productionAttempts` in `actorReceipts[].productionAttempts`, including capture failures before a move decorator exists. The top-level `productionAttempts` still belongs to the parent process. An actor's `receipt` keeps its existing move/candidate observation when available, otherwise falls back to its last production attempt; missing stages remain explicit. A child that exits before final IPC can still have missing evidence. Each actor receipt also carries `phaseTimings`: numbers measured on one process's own clock (never compared across processes) for spawn to `hello`, the actor's own import time, `start` to `result`, exit, the actor's `move-entered`, `move-finished` and `archive-returned` offsets (sent as they happen, so a run whose `result` never arrives keeps them) and, when a wait gives up, its `wait_timeout` or `actor_exited` outcome and how long it waited (#1973). These observations do not change archive outcomes, deadlines or qualification gates, and retaining a failure is not a readiness repair.

**Waiting for a skill evaluation?** The required `Validate skills` job checks receipts in its last step, `Require current skill evaluation receipts`. A missing or stale receipt blocks the merge there. The harness tests, release dry runs and native Windows source checks can finish while you wait. The release checks receipts again on the commit it will publish, even when it skips tests the dry runs already ran.

**Keep the always-on context small.** `Validate skills` runs `scripts/check-context-budget.mjs`, which measures what every Copilot session receives from Desk at start (the boot text on a clean desk, `using-desk`, the startup line and pointers) and fails when the boot text or `using-desk` passes its budget in `scripts/context-budget.json`. Cut the text or move it into a skill that loads on demand; raise a budget only with an eval that shows the text earns its place.

**Keep lockfiles public.** Hosted gateway tests run `node hosted/infra/check-lockfiles.mjs` for every tracked `package-lock.json`, including lockfile-only changes. Registry tarballs must resolve from `registry.npmjs.org`; the hosted lockfile also requires sha512 integrity. Repair a lockfile with `node hosted/infra/normalize-lockfile.mjs <path>`, which preserves versions and verifies integrity using the configured registry.

**Releases.** A merge can release at once when the newest successful pull request attempt passed both `CI gate` and `Windows suite` on exactly what landed. The step that checks every shard and file must have passed too. A docs-only pull request can merge without that step, but it cannot vouch for earlier code awaiting release.

GitHub can remove the pull request from the run after merge. The gate step records the test merge SHA instead.

[The release gate](../.github/scripts/release-gate.mjs) checks its parents against the actual previous `main` and pull request head, and its tree against the landed tree. A job's start time or the pull request's title proves none of that.

If `main` moved, its usual test turn still applies. Linux and Windows run in parallel. `Release checks` waits for both, not for the Mac. `Start Desk release` asks the existing automatic workflow to check again. Its summary names the commit, run, attempt and Mac status.

Only the latest attempt on that exact commit counts; an incomplete list or a partial rerun missing a verdict cannot combine results from different attempts.

The full `CI gate` still waits for `macOS checks` and reports red main. Neither shortcut clears an open red-main issue, including for a repair. A full pass carrying every recorded failure can clear a stale hold.

To verify delivery, compare the later suite verdict with the release push time and check the release's parent, not just the workflow conclusion.

The gate and the last check before publication read 50 jobs at a time from the exact attempt, up to 500 jobs. [One release](https://github.com/ourostack/desk/actions/runs/53138360500/job/164552687471) got HTTP 502 five times asking for 100 jobs on the second attempt of #4778. Five smaller pages returned all 214 distinct jobs.

GitHub can add jobs between pages as [Windows or macOS finishes](https://github.com/ourostack/desk/actions/runs/53187798803). If the count changes, both checks start again at page one, up to twice.

A job marked `requested`, `waiting` or `pending` with no conclusion counts as queued. It cannot supply a passing verdict.

A count that keeps changing, a short page, an unidentified job or a failed or cancelled check still stops publication.

When the full run finishes it wakes the gate again. A dispatched `desk MCP tests` or `desk MCP tests on Windows` counts only for its own suite. A skipped, cancelled or partial run is no pass. While the tip waits, automatic stable releases take the newest verified commit on `main`’s first-parent history that descends from the last stable release. Runs of one stage go one at a time with at most one waiting; a newer automatic run replaces the waiting one, because each judges the `main` it finds when it starts. An automatic run that finds a requested `rc` or `stable` still publishing releases nothing, and the requested run starts a new one when it is done. Explicit stage changes wait for full CI on the tip.

The [release workflow](../.github/workflows/desk-release.yml) builds and checks that exact input. A fresh read-only job checks the input’s CI and red-main issues again before publication. One atomic push advances `release` to the checked stable commit. If newer changes are pending, `main` keeps them and records the checked release as a second parent, removing only its unchanged fragments. This keeps the new version off unverified code. The next build continues from the stable branch’s version and changelog; the next release from the tip brings `main`’s version and notes up to date. Only a `Release Desk <version>` commit that descends from a pull request’s merge earns it a `released` label.

The Claude Code marketplace on `main` points only Desk at `plugins/desk` on `release`. Desk’s Claude manifest there supplies its version. The [Claude Code plugin load check](../.github/scripts/test-claude-marketplace.mjs) uses a local Git remote where `main` records the candidate but keeps an older Desk version and different files. It compares both an upgraded install and a fresh install with the candidate, then checks that every plugin loads. It also checks the proposed marketplace against the current stable Desk. A dependency update outside that Desk’s supported range must wait for a compatible stable release.

The publication job reads the list of files a release may change from the verified input on `main`. A newer tip can have different release rules: for example, older releases still updated the Claude marketplace version. The job never takes the list from the proposed release bundle.

If another merge lands during the build, an automatic stable release with full main CI keeps the checked artifact. Confirmation checks each newer commit on `main`’s first-parent history, newest first, until both suites pass on one commit. A pending tip cannot hide a failure underneath it, even before the red-main issue opens. If `main` moves after confirmation, the push job checks that range again. If `main` moves during the atomic push, the job fetches the new tip and retries once with the same artifact. A changed fragment or intervening release stops publication. An input backed only by pull request checks, a stage change or a second race goes to a new run. GitHub’s `remote: fatal error in commit_refs_rules` (#2373) uses the same single retry after 5 seconds. Other push refusals fail immediately.

**Stuck pull requests.** [Keep pull requests moving](../.github/workflows/pr-keep-moving.yml) names the files that conflict with `main` once per head commit, even on a draft.

A sweep every five minutes looks for conflicts on every open PR, because a conflict can prevent CI from starting and GitHub's policy blocks `pull_request_target` here. GitHub may delay or drop a scheduled run.

The workflow runs only code from `main`. [The script](../.github/scripts/pr-keep-moving.mjs) uses `git merge-tree` to check the head without checking it out, including while GitHub reports `UNKNOWN`.

A push to `main` starts a conflict sweep too. A failed PR test run or an hourly sweep looks for failed required checks instead.

Of the sweeps waiting to run, only the newest of each kind is kept, because each reads every open PR. The replaced runs show as cancelled in the Actions list, but not on `main`’s commits: the queue is on the workflow, so they are cancelled before they have a job (#4055).

A sweep that fails does put a red cross there, so it retries a read up to twice when GitHub itself fails, and reads full checks one PR at a time, only for red ones not yet told.

Only non-drafts get a notice naming failed required checks and advising a merge when behind. The workflow never updates branches: a push with its own token would leave checks stale.

**Red main.** When a check fails on `main` after the merge, its workflow opens a `main is red: <check>` issue labelled `red-main`, and the issue closes itself when the check passes on a `main` commit that carries the failure. Because `main` runs finish out of order, `report-main-health.sh` skips opening or updating the issue when a newer `main` commit carrying the failed commit already has a green `Main tests` run, or that check passed in one that is still going or that the other suite failed; if that lookup fails, it still reports the failure. The issue lists every merge the failing run tested; the failing test and that list say whose it is. The author of the pull request that turned `main` red fixes or reverts it within 30 minutes. If that author is gone, whoever reads the issue first reverts the merge commit through a pull request. Agents draining this repository's issues take `red-main` issues before anything else. A random failure gets its own issue before anyone reruns it.

**Factory reason text.** [The failed check](https://github.com/ourostack/desk/actions/runs/52085888779/job/161054887574) recorded only the Contents API's HTTP 403. After a temporary HTTP error or timeout on GitHub's raw file service, [the check](../scripts/check-factory-reason-text.cjs) now reads the file from a fresh, credential-free Git clone of Factory's `main` instead. The log and summary show the first error and either the exact revision read or the Git failure. A refusal stops the check. `NOT CHECKED` means the comparison could not run and fails CI; `FAILED` names the reasons missing from the table.

**Interrupted coverage shards.** Check the checkout time first. One fetch took [446 seconds](https://github.com/ourostack/desk/actions/runs/51795796626/job/160127519972). [Another checkout](https://github.com/ourostack/desk/actions/runs/51814167636/job/160186005813) left only 30 seconds for tests. [`Quick checks`](https://github.com/ourostack/desk/actions/runs/52283017362) once spent its whole 10 minutes on one, and `main` went red (#4077).

So every job in `desk-mcp-tests.yml` stops its checkout after one minute, or two if it starts beside `Keep a copy of the code`.

That job keeps the full history as an artifact, trying its own checkout a second time if [the first stalls](https://github.com/ourostack/desk/actions/runs/52455493807/job/162273123339) (#4222); the stalled job restores it, retrying the download once.

A job that starts beside it waits up to 30 minutes for the copy, because its machine can come long before the copy’s. A later job waits up to five, because a second try makes the copy late.

The gate ignores a lost copy that no job needed. Cancellation stops the recovery. If the copy can’t be had, the job fails before its tests start. A new job has to use the same shared steps, or `workflow_concurrency.test.js` fails.

Windows shards stop a checkout after two minutes, because [one fetch](https://github.com/ourostack/desk/actions/runs/52219668099/job/161485272931) took 878 of the job’s 1,500 seconds (#3966). [Repeating the fetch](https://github.com/ourostack/desk/actions/runs/52227778997/job/161510453369) stalled too, so the shard then restores a full copy kept as an artifact, retrying that download once as above. On a pull request that is the copy from `Keep a copy of the code`, which the shard waits up to five minutes for; on main and on a dispatch the suite’s first job kept it before any shard started. If the copy can’t be had, the shard fails before its tests start.

Asking the Git server again isn’t enough: [shard 2](https://github.com/ourostack/desk/actions/runs/51992361996/job/160753472530) and [shard 16](https://github.com/ourostack/desk/actions/runs/52093006674/job/161076434563) each timed out twice on the same fetch. The logs don't show why the transfers stalled. The copy holds all branch and tag history, for the coverage merge base and the [previous reader](../tests/desk/mcp/__tests__/factory/context_queue.test.js).

Coverage shards set up Node without restoring npm's cache from GitHub Actions. On [shard 12](https://github.com/ourostack/desk/actions/runs/52061367888/job/160975144044), the cache lookup timed out and a retry restored the cache, but setup never finished before the job limit. Each shard still runs `npm ci` from the committed lockfile. A failed install stops the shard, and [the merge rejects missing reports](https://github.com/ourostack/desk/actions/runs/52061367888/job/160978783241).

A machine can also stop answering during the tests. Its watchdog stops with it, so [shard 5](https://github.com/ourostack/desk/actions/runs/52238783414/job/161545366000) was closed at the job limit with no log or artifact ([#4001](https://github.com/ourostack/desk/issues/4001)). GitHub leaves such a job's running step at `in_progress`, while failed tests, a time limit and a cancellation all end their step. When one job of a first attempt ends that way, [another machine reruns it once](../.github/workflows/rerun-lost-machine.yml), for the Windows suite too, and its summary names the lost machine. Two lost machines in one run, or a second loss, stay red: look for a cause they share. A rerun on `main` may not wake a release that was waiting for it, because GitHub starts no workflows from most events its own token causes. The next merge or the daily release run picks it up.

The stuck-shard watchdog prints the shard's latest atomic `timings.json` and saves the process tree in `stuck-process-tree.txt` before stopping its group. Check `file_seconds` for time spent on earlier files. Each `running_files` entry gives the file and `started_at`. A `worker_summary` means the reporter received the worker's test counts at `received_at` but hasn't recorded file completion. It proves neither exit nor success. A missing summary alone can't tell whether the worker or the reporter stalled.

Find `runner_pid` in the tree. Compare its cumulative `TIME` (CPU in hours, minutes and seconds) with `runner_cpu_ms_at_start` and, when present, `worker_summary.runner_cpu_ms` (milliseconds). A large increase points to CPU work in the parent; little change suggests waiting. A `Z` child had exited by the dump. Its elapsed time measures its age, not how long it was defunct ([#3278](https://github.com/ourostack/desk/issues/3278)).

**Status-budget diagnostics.** [Quick checks and the coverage shards](../.github/workflows/desk-mcp-tests.yml) enable `DESK_STATUS_DIAGNOSTICS=1` for two status tests. They stage `status-request-diagnostics.jsonl` (Quick checks) or `status-request-diagnostics-<shard>.jsonl` (coverage) inside the checkout, which the real-home guard allows. When Quick checks runs a changed status test, it uploads the receipt as `desk-status-quick-attempt-<run_attempt>` (with `-retry` if the first upload failed) even if the test fails and the coverage shards never start.

After a coverage runner exits, including on failure, the next non-cancelled step copies that exact file into the normal shard artifact. Staging outside the shard output preserves the runner's empty-output-at-start contract. A failed copy is a failed step; a shard without either test (or a process killed before publication) may have no receipt, reported explicitly by the copy step.

The [process test](../tests/desk/mcp/__tests__/runtime/status_process_latency.test.js) prints the slowest round trip and records every completed `desk_status` call in `statusTimes`, including which destination it sought.

Compare `wallMs` at the client with `dispatch` in the answering MCP process: elapsed time, process CPU (including workers), event-loop active and idle time, and [Linux run-queue time](https://docs.kernel.org/scheduler/sched-stats.html#proc-pid-schedstat) on the answering thread when available. The 200 ms cap applies to the whole round trip: scheduler delay can overlap other waits.

Neither the 225 ms failure at the initial desk (#3010) nor the 834 ms failure after switching desks (#3016) recorded those counters.

A separate case holds the destination's search index open for exclusive access until Desk reports `SQLITE_BUSY` and returns that desk's status.

When a status call hits the 200 ms cap, the failed job logs `overlap` beside `slowest` after shutdown. This keeps the request interval, overlapping stages and drop counts available if a full workflow rerun removes the [original artifact](https://github.com/ourostack/desk/actions/runs/51132429024/job/157906387335). `overlap: null` means no trace arrived. `stages: null` means the trace lacks a complete request interval; an empty list means no recorded stage overlapped it.

For a slow call, match `statusTimes[].call` to `trace.requests[].requestId` in the same scenario. Check **all** `trace.stages` that overlap that request’s `startMs`–`endMs` interval. A stage’s `requestId` identifies the call that started the work. An earlier call can still be inspecting the root, and background work can have a null ID.

`synchronous: true` marks search startup and the SQLite adapter’s `pragma`, `exec`, `prepare` and `close` calls on the answering thread. Other admission work, opening the database, running prepared statements and unrelated callbacks can still account for unmeasured time.

A long asynchronous `root_inspection` alone does not explain active time. The [212 ms call on desk A](https://github.com/ourostack/desk/issues/3045) predates this trace.

If `wallMs` greatly exceeds `dispatch.elapsedMs`, also check synchronous stages between the previous dispatch and this one in the full artifact. The log’s `overlap` starts at dispatch, so it misses work that delayed the server from reading a request. In [#3088](https://github.com/ourostack/desk/issues/3088), the first schema `index_exec` took 121 ms and ended less than 1 ms before dispatch. The trace does not timestamp the request’s arrival at the pipe.

The process test uses the same limits and drop counts as the protocol fixture below. It checks for leftover children as soon as the session closes, then sends the trace even if that check failed. If shutdown prevents delivery, `trace` is null and the client still publishes its samples.

The [late-workspace protocol fixture](../tests/desk/mcp/__tests__/runtime/late_workspace_protocol.test.js) buffers up to 128 JSON-RPC requests and 2048 stages, reports dropped entries, and writes only after session shutdown (including failed assertions). Publication failure does not replace a prior close/assertion failure: both errors are retained in an `AggregateError`; either failure alone remains a failure. Unattributed stages and stages whose request was not recorded (including request overflow) increment `dropped.stages` and their separate reason counters without retaining extra stage records. Disabled mode remains inert. An unfinished request retains `endMs: null` and `metrics: null`; a pending stage likewise has no fabricated completion measurements. To use the same opt-in locally, set `DESK_STATUS_DIAGNOSTICS_OUTPUT` to a file in an existing test-owned allowed directory; without it, the fixture prints the buffered receipt after shutdown. Ordinary status calls neither enable these measurements nor change their response.

The [collector](../tests/desk/mcp/__tests__/runtime/_status_diagnostics.js) retains the initiating request ID through asynchronous runtime detail, even if that request has already answered. `session_dispatch` and `runtime_detail` bound the outer work; source stages cover root inspection, search, active tasks, factory and local sync. Times are fixture-relative monotonic milliseconds. Process CPU includes worker/background threads; optional main-thread CPU and event-loop active/idle include unrelated callbacks over the same interval, not request-only CPU. Missing APIs remain null, overlapping intervals must not be summed, and active time does not distinguish synchronous blocking from host descheduling. Admission waits and joined/cached detail have only outer boundaries, not separate attributed stages. These diagnostics preserve the existing 750 ms cap and destination checks; a local capture is not covered Linux qualification or a cause for the original #1435 delay.
