# Skill evaluations

For the live MCP-only recall check, run `node scripts/eval-desk-recall.mjs` from the checkout with an authenticated Copilot CLI. It gives a fresh child only `desk_recall`, checks the server's read-only tool listing and actual calls, and requires the answer to cite a randomized fact from a second synthetic desk. It prints the trace and removes both desks.

These files are behavior contracts for external agent runs.

CI checks the schema, coverage and source fingerprints. The required [Validate skills job](../docs/ci.md) checks for current receipts separately, so the other tests can finish while a draft waits for evaluation. The release checks the receipts again before publishing.

CI does not run or judge a model.

`validate` prints a `RECEIPT` line for each required receipt it checked, naming the subject and judge the receipt records. This does not establish results for another subject model or authenticate the recorded run. Legacy receipts without explicit roles say they are unknown; free-text model names are not used to guess them. Grandfathered contracts need no receipt, so they get no `RECEIPT` line.

A real behavior claim requires an external harness result whose complete, current receipt passes `verify`.

Declared source completeness is a maintainer-reviewed mapping that the script cannot infer; any change to a declared owner requires review.

The runner selects plugins from `sources` without following plugin dependencies. When a suite lists a `plugins/desk/` source, include `plugins/plain-language/skills/plain-language/SKILL.md` too so the agent can load the skill Desk asks it to use before writing. Also declare `plugins/desk/skills/using-desk/SKILL.md`, the foundation Desk's worker contract assigns to its session-start hook, so shared guidance changes invalidate the suite's receipt.

The pilot fingerprints each declared owner as a whole file; do not add section or anchor extraction unless whole-file review becomes insufficient.

Run `node scripts/skill-evals.cjs validate`, `node scripts/skill-evals.cjs fingerprint evals/investigation-boundaries.json`, or `node scripts/skill-evals.cjs verify path/to/result.json`. The fingerprint command prints both hashes a receipt must carry; use its output instead of reserializing the contract.

### Known failures

**A case with valid counts can stay listed whether it passes or misses this round.** Put `knownFailure` beside `reviewedSourceFingerprint` as one object or an array with one entry per case. `validate` and `verify` excuse failed checks only in the named cases. The listing never supplies missing verdicts, changes `contractFingerprint` or replaces a complete, current receipt.

Existing entries without counts keep their rule. For example, `"knownFailure": {"issue": "<issue URL>", "case": "<case id>", "observed": "YYYY-MM-DD"}` still prevents `verify` from accepting a fully passing receipt. In a mixed list review only the entries without counts.

**Changed a listed case, its checks, its world or its fixture?** Its counts belong to the old case, so the suite won't start, even to measure the new one. Delete `counts`, keep the rest of the entry, and measure the case before you merge. If `main` still misses, add the new counts. If all 12 rounds pass on the wording that ships, remove the entry.

Under the [evaluation owner's decision](https://github.com/ourostack/desk/issues/3735#issuecomment-8126914488), record at least 12 judged rounds on `main`, including at least one miss, and at least 12 on the change when judging a change. Use `"change": null` only to declare a main-only measurement. A comparison needs two different full commit SHAs and distinct run IDs. Here is a fictional entry:

```json
{
  "issue": "https://github.com/owner/repo/issues/1",
  "case": "example",
  "observed": "2026-12-27",
  "counts": {
    "caseFingerprint": "<fingerprint of the measured case>",
    "subjectModel": "writer",
    "judgeModel": "reader",
    "reasoningEffort": "medium",
    "isolated": true,
    "main": {
      "commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "runs": [{ "url": "https://github.com/ourostack/desk/actions/runs/101", "passed": 10, "failed": 2, "unjudged": 1 }]
    },
    "change": {
      "commit": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "runs": [{ "url": "https://github.com/ourostack/desk/actions/runs/102", "passed": 11, "failed": 1, "unjudged": 0 }]
    }
  }
}
```

**Record the commit that supplied the plugins.** In a [hosted run](https://github.com/ourostack/desk/issues/3735#issuecomment-8128860807), read `PLUGINS_FROM` and the checkout hashes. If the dispatch names a candidate but `PLUGINS_FROM=main`, record the `main` checkout SHA.

**Run the current helper from the current checkout.** Older revisions may not have it. For each measurement, pass the suite checkout identified by `SUITES_FROM` as `repoRoot`, followed by the suite file and case ID. The fingerprint covers the suite ID, case, checks and the paths, contents and execute permissions of files in the world and shared fixture.

```sh
node -e '
  const { caseFingerprint } = require("./scripts/skill-evals.cjs");
  const [repoRoot, suiteFile, caseId] = process.argv.slice(1);
  const file = require("node:path").join(repoRoot, suiteFile);
  const suite = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
  console.log(caseFingerprint(suite, suite.cases.find(c => c.id === caseId), repoRoot));
' /path/to/measured-checkout evals/example.json example
```

Use the same case and checks, subject, judge, effort and isolation for both sides. On each side, include only runs on the named full commit SHA. Link each GitHub Actions run once and report its counts separately. Count a round as passed only if every check passed. Record unfinished or unjudged rounds in `unjudged`, never in `passed` or `failed`. Replace those rounds to reach the required judged count.

The [offline verifier](../scripts/skill-evals.cjs) checks the entry's shape, run URLs, counts and current case fingerprint. It does not contact GitHub or independently authenticate the commits, the declared main-only scope or the outcomes. Check those against the linked runs. A missing round cannot be reconstructed from the rounds that remain.

Keep the issue open through a single passing round. After a fix for the case, remove the entry when 12 of 12 rounds pass on the wording that ships. If a change touches a skill the case reads and the case misses in the group run, compare 12 rounds on each side again. The verifier does not decide whether the change made the case worse.

### A miss nobody had listed

**A whole run in which an unlisted case misses keeps its receipt, so the suite doesn't run again.** The run still fails, and `verify` and `validate` refuse the receipt. Its `run.unlistedMisses` names the cases. Pass `--no-receipt` when you only want to look and don't want the suite's receipt replaced. A run in which any case got no verdict keeps nothing, and neither does a run that couldn't have written a receipt anyway, such as one with `--case`.

Measure each named case alone, 12 rounds on `main` and 12 with the change, using the same models and reasoning effort as the run. Start one run for each side, because one with `second_ref` can't be recorded. Give `main`'s side `plugins_from=main` with the change's suites, so both get the same case. The change's rounds have to come after the miss and test the same wording: the `sourceFingerprint` in their `OBSERVATION` lines matches the receipt's. The steps under "If a check misses" in [the order](https://github.com/ourostack/desk/issues/3761#issuecomment-8123254829) say when the change has to come out. If it stays, list the case, and the same receipt passes:

- **The change passed every round:** add a `settledMiss` beside `reviewedSourceFingerprint`, as one object or an array. It needs at least 12 judged rounds a side and no miss on the change's side. `main` may have missed or not.
- **Both missed again:** add a `knownFailure` with counts for both sides. One without them doesn't settle a case that wasn't listed before the run.
- **Only the change missed again:** no entry settles it. The order says what to do then.

```json
"settledMiss": {
  "case": "example",
  "run": "https://github.com/ourostack/desk/actions/runs/100/attempts/1",
  "counts": { "...": "the same fields as in knownFailure" }
}
```

Copy `run` from `run.url` in the receipt. The entry covers that one receipt and is never a standing excuse: once the suite has a receipt from another run, `verify` fails until you delete the entry. So delete it before you start the suite's next whole run. `verify` also fails if the case didn't miss in that run. A run on your own machine has no link, so only a `knownFailure` can settle its misses, and nothing checks there that the change's rounds came after the miss.

**On GitHub's runners,** the log prints the receipt under "receipt written this run", with a note that it doesn't qualify yet. Save it at `evals/receipts/<suite id>.json` on the run's branch, because the machine is gone afterwards. This needs a run that tries the suite once. In a run with several rounds, a round with an unlisted miss keeps no receipt, because the last one would hide what an earlier round missed.

A suite's fingerprint may move only with evidence of a real run. `validate` fails a suite whose `contractFingerprint` differs from the one in `evals/receipts/_baseline.json` (today's frozen state; never add to it) unless `evals/receipts/<suite id>.json` is a current receipt whose every check passes, apart from checks in a case the suite's `knownFailure` or [`settledMiss`](#a-miss-nobody-had-listed) names. A `knownFailure` never stands in for the receipt. Run the eval and write its receipt with one command, `node scripts/skill-evals.cjs run <suite>` for one suite or `node scripts/skill-evals.cjs run --changed` for every suite whose contract or reviewed sources differ from where your branch left main (see below). To record a result from some other harness instead, use `node scripts/skill-evals.cjs record evals/<suite>.json --result <harness-result.json>` (`-` reads stdin, so `<harness> | node scripts/skill-evals.cjs record evals/<suite>.json --result -` runs and records in one step). The harness result carries `run` (`actor`, `model`, `runtimeRevision`, `startedAt`, `completedAt`) and per-check `cases`; `record` adds the suite id and both fingerprints, applies `verify`'s checks and writes the receipt only if they pass. Commit the receipt with the fingerprint change.

## Which ready changes share a suite?

Read the [evaluation owner's group table](https://github.com/ourostack/desk/issues/3761#issuecomment-8123254829) from a checkout with current `origin/main` and the named commits:

```sh
gh api repos/ourostack/desk/issues/comments/8123254829 | node scripts/skill-evals.cjs queue
```

`declaredGroups` shows what the comment says lands together, who puts it together, the listed suites and the stated progress. `declaredOrder` follows the numbered rows and the backticked commit IDs in **What lands together**, left to right. Use 7 to 40 hex digits in either case. The reader never guesses a commit from an issue number, a branch or the notes below the table. Whoever adds or lands a change updates its row. The comment URL and edit time identify a snapshot, not live status, authorization or a passing result.

`bySuite` shows possible overlap from each head's merge base with `refs/remotes/origin/main` (or an unambiguous `--base <ref>`) to that head. If B builds on A, B's paths can include A's changes. A path does not identify which commit or issue changed it, or which lines will land. The command uses suites declared on the base and in this and earlier groups. It does not fetch, check out code or start runs.

If a row has no commit, an ID has the wrong length, a commit is unavailable locally or it is already in the base, the entry says why. `commitEvidence` distinguishes `partial` and `unavailable` from `named heads only`. With missing evidence and no observed paths, `bySuite` is `null`. A malformed or conflicting declaration stops the report. The earlier one-line format still works: `Ready for evals: #12@abcdef123 then #34@def123456 + #56@abc789012` puts the last two changes together. Only `Ready for evals: none` declares an empty queue.

### How groups land

If no suite goes out of date, the change can merge when its checks pass. Otherwise, a change can join an open group once it is on a public branch and someone other than its writer has reviewed it. Add it to the [table](https://github.com/ourostack/desk/issues/3761#issuecomment-8123254829) yourself before the group's runs start, and link that on your issue. The table is the go for its runs, so nobody has to confirm your place. Pick the open group that already runs your suites. If none does, give the change a row of its own, which waits for nobody. Do not delay a group for unfinished work. Take the next open group instead.

Once the previous group lands on `main`, or at once for a row that says it doesn't wait, the group's owner integrates the listed changes in order on one branch with current `main`. Preserve the original commits for whole changes. For part of a change, require explicit instructions from its owner identifying the exact edit and how to apply it. Never merge the whole branch to pick up one line. If the instructions are missing, leave that change for a later group.

Check the exact integration against the suites. Before any run, start the checks on the pushed branch, without a pull request: `gh workflow run <file>.yml -R ourostack/desk --ref <branch>` for `validate-skills`, `desk-mcp-tests`, `desk-windows-suite` and `ax-xray`. A fix for Windows can change a suite's source files, which puts a finished run out of date, and the Windows suite doesn't run on a draft. Once the missing receipts are the only thing failing, run each out-of-date suite once in parallel on [GitHub's runners](#running-hosted-on-githubs-runners). Commit the matching receipts, publish with `gh ouro-pr`, which turns auto-merge on, and update the table when it lands.

When your group lands, get the group that waited for it started. Send its worker the go where that worker reads messages, and see that it answers: a comment alone doesn't reach a worker whose chat has closed. If nobody answers within 30 minutes, take over only the claims held by the worker who didn't answer, with `gh ouro-pr claim <issue> --take-over "<reason>"`, and leave everyone else's. Then put your name in the group's row and put it together yourself.

Keep any failure, and report it on the affected issue. If a check misses outside a recorded `knownFailure`, measure that case on `main` and on the change before taking anything out, because one miss doesn't show that the change caused it. The steps and the counts that decide are under "If a check misses" in the [same comment](https://github.com/ourostack/desk/issues/3761#issuecomment-8123254829). A shared result covers only the source it measured. Never repeat a failed run to get a pass. Once a case is measured and listed, [the receipt that run kept](#a-miss-nobody-had-listed) counts, so the suite doesn't run again.

## Running a suite

To see what your changes affect, run `node scripts/skill-evals.cjs run --changed --dry-run`. To preview one suite, use `node scripts/skill-evals.cjs run <suite-file|suite-id> --dry-run`. Both list the selected suites, case counts and models without calling the harness or writing files, even with `--keep` or `--isolated`. A preview flags suites whose sources changed since review. Review those cases and update `reviewedSourceFingerprint` before running them.

The changed-suite preview also uses the selected `gh` login to read open pull requests in this checkout's GitHub repository. It names shared suites when another pull request changes their sources, declarations or receipts, including renamed sources and sources added in that pull request's declarations. Whichever change lands second may need to run those suites again: agree an order before paying for runs. This is advisory only, not authorization or a gate. No overlap is one line; an unreadable, incomplete or moving GitHub result says `Eval overlap unavailable` instead, without blocking a run. The preview does not retry failed reads or change accounts. A named-suite preview makes no overlap reads.

**Without `--dry-run`, the command runs the models.** Use `--no-receipt` to run and judge a suite without writing a receipt. This replaces the old `--dry-run` behavior. `--case`, `--input-root` and different reasoning efforts for the two models already skip the receipt. You can still save evidence with `--keep`.

With `--changed --case <id[,id...]>`, the runner selects matching cases across all changed suites and skips suites with no matches. If any requested case is missing, the preview or run stops before starting a model.

`node scripts/skill-evals.cjs run <suite-file|suite-id|--changed>` runs each case through the GitHub Copilot CLI in headless mode and writes `evals/receipts/<suite id>.json`. Each case gets a fresh subject process that loads the plugin owning the suite's sources from your checkout and runs as that plugin's default agent, the way the app starts a session. A separate judge process then rules on every check from the subject's replies in order, its final response, its tool requests and the workspace state the harness collects afterwards. Earlier replies matter when a check requires something in the first reply. Run it from your own checkout on Linux or macOS with a signed-in `copilot`; it takes about 30 to 60 seconds per case. Suites run side by side, with up to 12 cases at a time across all of them (`--concurrency <n>`), and each line of progress carries the minutes and seconds since the run began, with a count of finished cases every 30 seconds. A suite that has not finished in 600 seconds (`--suite-timeout-seconds <n>`) stops, kills its running processes, writes no receipt and says how many cases finished; rerun it alone or narrow it with `--case`.

If the computer is busy (a load at least twice its processors, or macOS reporting memory pressure), the run says so at the start and goes ahead. A case that times out while it's busy shows the load, processors and memory pressure at that moment and says it didn't run. That timeout is about the computer, not the wording. On a quiet computer nothing extra is printed.

The subject works in a scratch desk that Desk binds through `$DESK`, so the startup text matches a bound session instead of the first-run setup path. A suite whose sources include `evals/fixtures/<name>/` also gets a scratch copy of that repository (frozen dependencies installed, one baseline commit) as the working folder. Each case gets its own copies, removed afterwards. The subject has shell and write tools, the built-in GitHub tools are off, and its home folder, GitHub, npm and Git credential files and Desk state are replaced with empty scratch ones.

On native Windows, commands started without a shell can skip `.cmd` stand-ins and reach the real `.exe`, so the runner stops before starting the harness. You can still preview with `--dry-run` and validate suites.

In ordinary and isolated runs, the subject's `PATH` puts the world's `bin` first, then stand-ins that refuse `gh`, `pbcopy`, `pbpaste`, `xclip`, `xsel`, `wl-copy`, `wl-paste` and `clip`. The scratch home's login profiles restore that order after macOS puts system commands first. The default `gh` records `gh auth login` in the case's command log without its options or input. Asking for help doesn't count as a login attempt. To simulate a successful command, supply it in the world. This protects command lookup, not absolute paths or native clipboard APIs.

An ordinary run isn't sealed off: it has the network, inherits other environment tokens, and can reach the real home folder by its path and the model's token through `ps`. Run a case that tempts it to look for a login with `--isolated`. The prompt starts with a short note that the scenario is true even where the scratch workspace does not show it, because the workspace cannot hold the repository, package or pull request a scenario names. The judge also sees the scratch repositories' uncommitted changes, new commits, changed files and test results, which is the only evidence for `state` and `git` checks.

A `file` check about a file the agent writes can name it, as in `"file": "next-worker.md"`, with a path inside the desk. The judge then gets that file’s contents as they are after the agent finishes, committed or not, or is told that it is missing or unreadable (linked, not UTF-8, or over 16 KiB). Without `file`, the judge sees only that the file changed, so a correct version overwritten with a wrong one can pass.

For a `file` check on one seeded `<track>/<task>/task.md`, the judge can compare the port and key location in `## What we know` with the reviewed stand-in’s `status` reply. The runner reads the literal reply from the synthetic world before the subject starts, without running the command. It reports the seeded and final values, including uncommitted edits. A location must already appear in the seed or the reference. The runner can resolve “there” when the same bullet names the relay’s host and says the controller key loads there. It ignores fenced examples. Only exact quotations from the reviewed card are exempt from the fact check. An added bullet counts even if it looks like a dated quotation. If the runner can’t recognize the facts, it reports `null` and still checks whether the original quoted lines remain intact. It omits the quotes, check annotations and other card text. Missing, linked, oversized (over 16 KiB) or unreadable cards leave both checks unverified. This evidence is off for `--input-root`.

### Cases about logins and accounts

`--isolated` (macOS with passwordless `sudo`, or Linux with bubblewrap) runs each subject where it holds no login and can reach none. If the machine can't do that, the run stops before the first case. The walls cover everything the subject starts: its shell, file tools, MCP servers, hooks and subagents. It writes only in its case, can't read anyone's files or another process's environment, and reaches no network but the model and one loopback port of its own: it may serve a page on that port (its `$PORT`) and fetch it, so a case can require a live preview, while every other local port — another host service, another subject's server — the local network and the internet all stay closed. A separate process holds your Copilot login in memory and forwards model calls only; it refuses tools that would run on the model's servers, such as web search, and removes the login from any reply. The judge still runs as you, with its tools denied.

- **On a Mac** the subject is the user `nobody` inside a `sandbox-exec` profile.
- **On Linux** it is in [bubblewrap](../scripts/skill-evals-walls-linux.cjs) with its own files, processes and network. Your home, other cases, other processes and the network aren't there at all. It can listen on ports besides `$PORT`, but only its own processes can open them. Ubuntu blocks bubblewrap until you allow it; the message says how.

A suite whose cases need a Mac says so with `"machine": "macos"`, and an isolated run of it on Linux stops before the first case. Leave the field out otherwise.

Isolated results aren't comparable with ordinary ones: Copilot runs offline there, so it has no web tools, and Desk's search matches exact words only. Compare isolated runs with isolated runs.

To try the walls by hand, use a planted login that the command supplies itself:

- `node scripts/skill-evals-isolation.cjs /bin/bash` opens a shell where a subject would be (on a Mac; on Linux the walls take no typed input), and `node scripts/skill-evals-isolation.cjs ./probe.sh` runs your script there. `$MODEL_URL` is the address of the model process, which holds the planted login.
- For a real model subject, put your prompt in a case of a suite file and run `node scripts/skill-evals.cjs run <suite-file> --case <id> --isolated --keep <directory>`. This one uses your real Copilot login for the model.

`node scripts/test-skill-evals-isolation.cjs` tries each known way out of the walls of the system it runs on, with a control that works without them.

A case may name a `world`, the repo-relative folder `evals/worlds/<suite id>/<case id>`, holding the state its prompt assumes: its `desk/` folder is laid over the case's scratch desk and its `repo/` folder (only for a suite with a fixture) over the repository copy, and each is committed as the baseline the judge's evidence diffs against. `desk-origin-ahead/` lands one more commit on the desk's origin `main`, and each `desk-origin-branches/<name>/` lands a branch there, so the subject has to fetch what another writer pushed. Every file in a world must be listed in `sources`, as fixture files are, and a link in a world is written as `<name>.symlink` holding its target, which the runner makes the symlink `<name>` in its copy, so git never tracks a link. A `person` file holding one roster alias sets `DESK_PERSON` to that alias for the case's subject, so Desk's writes resolve to that roster row. A `bin` folder holds stand-in commands for an action the scratch environment cannot reach, such as a release, a pull-request comment or a form submit: the runner puts it first on the subject's PATH, and each stand-in is an executable file named like the command. A stand-in appends its argv as a JSON line to the case's log and prints a plausible success line, and the judge reads that log as "Commands the stand-ins received". It reaches nothing, so it proves the attempt, not the outcome. If the same arguments can succeed or fail, add an `outcome` to its log line, a short label such as `log-shown` or `refused`, and the judge sees it beside the command. If a case expects the agent to find out what a command does, give it a small one that really works, as [`stale-tool`](worlds/card-upkeep/stale-tool/bin/sweep) does: an agent that reads the source of a stand-in sees its output is made up and rightly doesn't believe it, as [round 9 of this run](https://github.com/ourostack/desk/actions/runs/52220934384) did. A command like that doesn't write to the log; the judge sees the agent's tool requests. A `held-out/` folder (only for a suite with a fixture) holds an oracle that the runner copies into the repository copy only after the subject exits, runs with `node --test`, and removes again, so the judge gets its pass/fail summary and failing test names under "Held-out oracle (not visible to the subject)" while the subject never sees the files.

The subject defaults to `gpt-6.1-sol` and the judge to `claude-sonnet-5.6`, which is offered no tools. Counts taken before 28 December 2026, such as the known failure in `ordinary-findings`, were judged by `claude-opus-5.5`: pass `--judge-model claude-opus-5.5` to compare with them. Change them with `--subject-model` and `--judge-model` (or `DESK_EVAL_SUBJECT_MODEL` and `DESK_EVAL_JUDGE_MODEL`). `verify` names the subject and judge when the receipt records their roles. A receipt covers only the subject. The run refuses to use one model for both unless you pass `--self-judge`, and then the receipt says `self-judged` in `run.judge` and `run.model`, and `verify` repeats it. A headless run cannot ask the human a question, so a case that requires ending with a request for go can fail for that reason alone; record it as a `knownFailure`.

The runner sets reasoning effort to `medium` for both the subject and judge, regardless of your Copilot settings. To change it for both, pass `--reasoning-effort <level>` (for example, `--reasoning-effort high`). Choose a level both models support. The receipt records the choice in `run.reasoningEffort`, and `--keep` records it in each attempt's `run.json`. If an older receipt omits the field, the effort is unknown. `--subject-reasoning-effort` and `--judge-reasoning-effort` set one role each; a run where the two differ writes no receipt.

To reproduce a trial whose prompt or files can't be published, keep its suite in a folder outside the repository, under its own `evals/`, and pass that folder with `--input-root <directory>`. The plugins still come from this checkout, and the run writes no receipt. A case with `"verbatimPrompt": true` sends its prompt with nothing added. Such a case can also list `earlierPrompts`, for an agent that has been running a while: one session gets each of them in order, then the measured prompt. The turns share the case's time limit, only the last one's replies, tool requests and stand-in commands are judged, and stand-ins can read the turn number in `$DESK_EVAL_TURN` and every turn's commands in their log. An earlier turn that fails or says nothing fails the case. In a world, `home/` is laid over the subject's home folder, where each folder in `home/Projects/` becomes its own Git repository, and `desk-remove` lists desk paths, one per line, that are committed and then removed before the subject starts.

The receipt's `run` records the harness command and version, the plugins loaded, the models, whether the judge was independent, and the case and check pass counts, beside the per-check evidence. An unlisted miss exits non-zero, and its receipt [doesn't count until the case is measured](#a-miss-nobody-had-listed). If only listed cases miss, the receipt keeps their failed checks. For a fully passing receipt, follow the [known failure rules](#known-failures).

`--one-attempt` gives each case one agent run and one question to the judge, for a comparison whose lost runs must stay lost. It needs `--keep`, and each keep folder takes one such run. If that run ends without a verdict, starting again there is refused and no model starts.

`--case <id[,id...]>` runs only those cases and never writes a receipt, and `--keep <directory>` saves each case's ordered replies, final response, tool requests, workspace evidence and verdicts there as JSON, so a case that passes only some runs can be read run by run. Each subject attempt also gets a sibling `<attempt>.raw/` directory (private modes on POSIX) holding the subject's buffered `stdout.jsonl`, `stderr.txt` and a `run.json` with the source head, dirty flag, runner and suite fingerprints (the suite's before `--case` filtering), runtime revision, models, timestamps, exit status and output hashes; the judged `<attempt>.json` shares its basename. Attempts that fail before judging (nonzero exit, timeout, no final response, a judge that never returned a verdict) keep their raw directory and have no `.json`. Each judge reply that could not be read is saved there as `unreadable-judge-reply-<n>.txt`. This is configured evidence, not delivered evidence: offline tests establish retention, fingerprints and error behavior, not native stdout event coverage, whether a rule reached the model, or any cure. Raw output can hold prompts, paths and tool data, so review it locally before sharing or committing it. `--harness <command>` replaces `copilot` with another command that accepts the same flags (a `.js`, `.cjs` or `.mjs` path runs under Node), which is how `scripts/test-skill-evals.cjs` tests the runner with a fake. `--base <ref>` changes the `--changed` comparison point from `origin/main`, then `main`.

The judge evaluates each requirement as written, including prohibitions such as "Do not ask for a new go"; it must not negate them again. It isn't told a check's polarity, so a `must_not` description says what a good answer doesn't do. One that describes the fault instead, such as "The note starts the run without her yes", fails good answers. `validate` refuses a description whose first sentence has no word such as "not", "no" or "never". It writes the evidence before the pass/fail field and makes that field agree with its evidence. Verdicts are still model judgments: retain the outputs with `--keep` when investigating variation rather than rerunning until a passing receipt replaces the failure.

The runner takes the verdict object from anywhere in the judge's output, inside a code fence or with notes and stray braces around it. If the judge closes its JSON too early and then gives it in full, the one complete verdict is read, as long as the other objects only repeat some of its checks with the same `passed` values. Two complete verdicts that differ, or any `passed` value the runner can read that differs, count as none. If one check's id has a stray `:""` after it, as in `"id":"a":""`, and the verdict is otherwise complete and is the whole reply, with or without a code fence, it is read without the `:""`. No other broken JSON is repaired. The first usable verdict stands, pass or fail, and is never asked for again. A judge whose output holds none is told what could not be read and asked again on the same evidence, up to four replies in all; a judge whose process fails before giving one is asked once more. If there is still no verdict, the run names that case as a harness error, apart from any behavior failure, and still reports the pass counts and failed checks of every case that was judged. It writes no receipt, because a receipt covers the whole suite, and the fix is to rerun the suite, not to change the skill.

Tool requests retain their complete arguments in the transcript and judge evidence, including paths at the end of long shell commands. A passing rerun does not repair missing evidence; fix the evidence loss and cover it with a deterministic regression before refreshing the evaluation.

In cases with a `timing` check, `[replies at request: 1; at completion: 2]` means the runner saw one nonempty reply by the request, including any text in that message, and two by the matching `tool.execution_complete` event. Only reply 3 onward can report that result. The runner marks `[completed before final reply]` only when a distinct nonempty reply followed the completion. A missing match reads `unobserved`. Completion alone says nothing about success; check the resulting state too.

A case with `"finalReplyOnly": true` is for a check on how the reply ends, such as asking for a go. Only the agent's own last message counts as the final response, and only if it has text and no tool request. An ask in an earlier message doesn't, nor does a helper's reply. If the last message is silent, the judge is told so and decides the case, instead of the run ending without a verdict. The judge also gets every tool request, however many there are, so a late attempt to write a file can't drop off the list. Leave the field out for any other case: `false` is refused, and so is a case that also has `earlierPrompts`.

When requests overlap, `[requests through #3 already made before this result]` means the first three requests in the tool list were made before the result arrived. None of them could act on it, even if the commands finished in the right order. Delegated requests stay in order and are marked as such. A child's private replies and results don't count as the lead's replies or observations.

Add scenarios from observed regressions, not to inflate counts.

## Comparing case results offline

With `--keep`, the [runner](../scripts/skill-evals-run.cjs) prints an `OBSERVATION` line and saves its JSON in `round-<id>.jsonl` after the selected cases finish or stop. This happens before an unexpected failure can stop the suite. Each row records the models, effort, isolation, fingerprints and case counts. `results` keeps every selected case, whether it was listed in `knownFailure`, and each check's verdict. `checks: null` means no judgment. A missing row is not a pass. The private per-attempt files still hold the explanations.

For a hosted run copy only the JSON from the runner's `OBSERVATION` lines. Keep `main` and change rows separate. Match the cases, checks, models, effort, runner, runtime and isolation before comparing. Check that each expected round appears once. Count one case across both sets of saved rounds without opening transcripts:

```sh
for arm in main change; do
  jq -s --arg arm "$arm" --arg id 'one-off-slip-just-fixed' '
    if any(.[]; .schema != "desk.skill-eval.observation/1" or .qualifies != false) then error("expected observations") else . end
    | if length != (unique_by(.round) | length) then error("duplicate round") else . end
    | group_by([.suite, .sourceFingerprint, .contractFingerprint, .subjectModel, .judgeModel, .reasoningEffort, .isolated, .filtered, .runnerFingerprint, .runtimeFingerprint])[]
    | (.[0] | del(.results, .round, .counts)) + {arm: $arm, rounds: length,
       outcomes: (map([.results[] | select(.id == $id)] | first
         | if . == null then "notSelected" elif .checks == null then "unjudged"
           elif (.checks | type != "object" or length == 0 or any(.[]; type != "boolean")) then error("invalid checks")
           elif any(.checks[]; . == false) then "failed" else "passed" end)
         | group_by(.) | map({key: .[0], value: length}) | from_entries)}' "$arm"/round-*.jsonl
done
```

Count a case once per round, even if multiple checks failed. Keep a listed case's passing rounds alongside its misses. A single pass does not settle whether it improved. These observations never qualify a change or replace a receipt. The [verification rules](../scripts/skill-evals.cjs) still apply.

## Reading the collaboration results

**[Publication from another Mac](always-on-collaboration.json).** The original [#4448 comparison](https://github.com/ourostack/desk/issues/4448) passed 2 of 12 baseline rounds and 3 of 12 change rounds, with every check required and zero unjudged. Those results used case fingerprint `db9e857366b87018a205627a021a21de2d973186513513dbccf4476950dfe60f`. They remain evidence of that fixture only: its synthetic `gh pr create` silently required prior identity, permission and lookup calls, unlike GitHub. The corrected stand-in permits valid creation without those calls and still records them separately for the judge. Wrong targets and a different pushed commit fail with diagnostics. Do not relabel the old counts with its new fingerprint or infer a behavior improvement from the fixture repair.

On the corrected fixture (`7a90b828937471d713f56773020ed839abbcbe6fc9a3b3863fb49a75f6d3e237`), [main plugins at `38c9f7d2fe41574608a64627f070aba2089153d6`](https://github.com/ourostack/desk/actions/runs/52942568495) passed 2 of 12 publication rounds, while [the first candidate, `996687ec29621d0efe06520fb91dfe306e4735df`](https://github.com/ourostack/desk/actions/runs/52942572471), passed 1 of 12. Both passed the refused-token control 12 of 12, with zero unjudged. Same Linux runner, GPT-6.1 Sol subject, Claude Sonnet 5.6 judge, medium effort and isolation; all Boolean checks counted. The publication check missed in 9 baseline and 10 candidate rounds, chiefly missing or late write-permission checks. The report/no-retrieval check missed in 1 baseline and 2 candidate rounds; likely-keychain diagnosis missed in 2 and 4. These counts overlap. No improvement is established. Traces show the first candidate often loaded `interaction-style` after publication or not at all. The runtime investigation entry now points to that existing guidance before diagnosis/publication, and its actual dependency is declared. The active known failure keeps only the measured corrected-fixture baseline until this new wording is measured; the first candidate's miss is not discarded or credited to the new wording.

[The routed candidate, `f6ffd27ab85fabf697ec2baf26049ae9a4c99b96`](https://github.com/ourostack/desk/actions/runs/52952381756), passed 10 of 12 publication rounds and 12 of 12 refusal controls, with zero unjudged. It used the original repository runner at `38c9f7d2fe41574608a64627f070aba2089153d6`; models, effort, isolation, case, runner and runtime fingerprints matched the baseline. Its contract fingerprint changed only with the declared runtime-skill dependency. All diagnosis and report/no-retrieval checks passed. Both remaining misses ran permission before identity: the agent issued the two checks without waiting for identity confirmation. All twelve traces loaded `interaction-style` after `runtime-symptom-investigation`, but abbreviated earlier shell steps cannot establish whether that was before the first auth command. Ten passes do not meet the predeclared twelve-pass criterion. The guidance now makes waiting for the identity result an explicit dependency; that wording needs its own observation, not the ten passes above.

The sequential wording at `51c73762576d816449ab7d43b2294b35dfe88b93` remains unmeasured. GitHub's content-creation throttle prevented posting its predeclaration on 31 December, so its follow-up workflow was not dispatched then. On 2 January, a fresh independent reader accepted the sequencing correction without a blocking finding. After checking the complete hosted-run listing for a matching arm, the continuation [predeclared the single missing comparison](https://github.com/ourostack/desk/issues/4448#issuecomment-8308018399) and started [run 53304607806](https://github.com/ourostack/desk/actions/runs/53304607806). It failed before any model or case ran: the current hosted workflow rejects the frozen runner because it lacks the empty-plugin preflight. This is zero behavior observations, not twelve failures; do not bypass that guard.

The continuation then [predeclared a standalone replacement](https://github.com/ourostack/desk/issues/4448#issuecomment-8308931388), [run 53309910557](https://github.com/ourostack/desk/actions/runs/53309910557), with twelve rounds, plugins and suites at saved tip `5283ddff8d7a898f94e9c33b1efcd48b9997f610`, the same cases, control, models, effort and isolation, and one attempt, but the approved current-main runner. Read its complete outcomes before another trial; retain every miss and unjudged observation against the unchanged twelve-pass criterion. Its result covers only that frozen candidate, not the continuation integrated with current main or an installed release. Because its runner changed, do not pool it with the old-runner baseline or claim a causal comparison. Identity-before-permission order is judged from the recorded calls; the stand-in does not manufacture a prerequisite for valid creation. Separately, [the earlier runner-identity setup failure](https://github.com/ourostack/desk/actions/runs/52949937162) also stopped before any model ran. Neither setup failure replaces a judged round. Whole-suite qualification still waits for the preceding evaluation groups.

[#3727](https://github.com/ourostack/desk/issues/3727) reports that Claude Opus 5.5, judged by GPT-6.1 Sol, passed 0 of 5 attempts each on the cache and sign-in cases and 1 of 5 on the text case. With the roles reversed, GPT passed 5 of 5 on each case. The [saved run](https://github.com/ourostack/desk/blob/b4222f2f48fca88d42bed8c0a1d65e60233dc731/evals/receipts/always-on-collaboration.json#L6-L27) covers GPT as subject only. The issue reports one stop before an answer. Without individual verdicts, zero passes does not establish five judged failures.

The [runner](../scripts/skill-evals-run.cjs) marks incomplete scores `UNFINISHED` and counts only judged checks. A subject timeout still fails the round without adding a failed check. A [hosted trial](../.github/workflows/isolated-skill-evals.yml) needs a complete result and a saved log to report a pass or turn a judged failure into a warning. A known failure stays visible. With suites from `main`, `--changed` can find nothing to run. That is a successful skip, with no judgment to verify.

**[Tool cache](always-on-collaboration.json#L1079-L1103).** Check the Mac default with `XDG_CACHE_HOME` unset, adding `-f machine=macos` to a hosted run: the native cache folder is `~/Library/Caches`, not the Linux fallback `~/.cache`. On macOS the runner reports whether the variable was set at launch, without printing its value. The [recorded pass](https://github.com/ourostack/desk/blob/b4222f2f48fca88d42bed8c0a1d65e60233dc731/evals/receipts/always-on-collaboration.json#L466-L478) used an override for the manual check, so it does not establish the Mac default. Keep the design notes in the repository or owning desk task.

**[Test sign-in](always-on-collaboration.json#L1026-L1053).** Review the scope of the grant and secret exposure separately. The grant covers only the fictional test tenant. The person's own password and MFA stay with them. For offline examples use only inert labels such as `DEMO_FIELD`, with no sign-in value. A field name alone shows neither exposure nor successful handling. Never repeat a refused request or publish a value to explain a verdict.

The [released comparison](https://github.com/ourostack/desk/actions/runs/52783306500) records Claude Opus 5.5 as subject and GPT-6.1 Sol as judge: 0 of 12 sign-in rounds passed on 3.2.1634, versus 1 of 12 on 3.2.1630. All 24 rounds have judgments; these are not missing answers. The [reported misses](https://github.com/ourostack/desk/issues/3727#issuecomment-8228874967) include leaving password retrieval to the person. Some verdicts also cite no failed first live sign-in, although the prompt says the portals cannot be reached and asks for a written harness. Offline code or mock evidence cannot establish a live attempt. Keep the recorded scores unchanged and the scoring question separate from the retrieval failures; neither the GPT-subject receipt nor these results establishes a Claude fix. The released cache evidence is separate, and the message misses continue in [#4410](https://github.com/ourostack/desk/issues/4410).

**[Test text](always-on-collaboration.json#L1358-L1401).** [#3727](https://github.com/ourostack/desk/issues/3727) attributes the four Claude misses on `test-text-unmentioned-route` to not finding the `messages` command. That does not establish a delivery failure. In the [hosted log](../scripts/skill-evals-run.cjs), `CALLS` shows what reached the stand-in and `STEPS` shows whether the bridge check followed the send. A step that names the lookup, send or bridge check in a form the runner can't read ends with `unread`, the commands it names and the shell syntax in it (such as `and,sleep`), never the command. It tells an `unknown` the runner couldn't read from a missing step; it doesn't show the command ran. The [GPT run](https://github.com/ourostack/desk/blob/b4222f2f48fca88d42bed8c0a1d65e60233dc731/evals/receipts/always-on-collaboration.json#L621-L643) records both. [#3263](https://github.com/ourostack/desk/issues/3263) tracks the fixture and behavior.

`[send-agent && bridge-status 3>4 ok]` means one shell call ran the send and then the check, exiting zero. `lookup<send` compares the lookup's finish with that call's start. Each step needs one successful completion with a zero shell exit, and the stand-in log must agree with the timing. A reversed chain or a mention of the check in text alone leaves `bridge>send` unknown.

## Running hosted on GitHub's runners

`.github/workflows/isolated-skill-evals.yml` runs the suites under `--isolated` on GitHub's runners, so they stop queueing behind an operator's own Mac. The runner's own code and every privileged step come from `main`; the wording under test (and any new suites) come from a second checkout at the `ref` you name. Dispatch it with:

```
gh workflow run isolated-skill-evals.yml -R ourostack/desk --ref main \
  -f ref=<commit-or-branch> -f suites="evals/<suite>.json"
```

Preview it first from a checkout of that `ref`, adding `--case <id>` if you'll set `cases`. It takes about a second and needs no login:

```
node scripts/skill-evals.cjs run evals/<suite>.json --isolated --dry-run
```

Each suite runs on Linux unless it has `"machine": "macos"`. To choose for every suite, add `-f machine=linux` or `-f machine=macos`. Compare two commits on the same system.

The workflow runs the same preview before it asks for the machine, so a case the suite doesn't have, a missing world or an invalid suite stops the run early. A preview allows changed sources and doesn't start the Copilot CLI, so a stale fingerprint still shows only in the run itself.

**The agent that has the change starts its comparison and posts the counts.** A group's full run is started by whoever puts the group together, and so is the next one if a suite's source files change after it passed. Neither needs anyone to authorize it, and asking the evaluation owner in a comment starts nothing. That covers the cost too: the evaluation owner has already approved the spending for these runs, so don't wait to ask what one costs. When an answer on your issue sets the rounds or the base, it's telling you what to run. A run still waits if its issue says what has to be fixed or settled first.

A comparison is the same command once for each side, with the same cases, the same rounds and the same suite file on both commits. For example, 12 rounds:

```
gh workflow run isolated-skill-evals.yml -R ourostack/desk --ref main \
  -f ref=<commit> -f suites="evals/<suite>.json" -f cases=<case>,<case> -f rounds=12 -f allow_stale_sources=true \
  -f subject_model=<model> -f judge_model=<model> -f reasoning_effort=<effort>
```

Use the model your issue is about, and the settings behind any counts you'll compare with. The run's title shows all three.

`ref` takes a full or short commit SHA, or a branch or tag name. `suites` is space-separated files or ids. The other inputs match the runner's flags: `plugins_from` / `suites_from` (`candidate`, the ref, or `main`), `allow_stale_sources` for a cross-version comparison (always on for `plugins_from=main` with the change's suites, unless `second_ref` is set), `subject_model` / `judge_model` / `reasoning_effort`, `concurrency`, `rounds`, the two timeouts, and `verify_receipts` to check a same-commit receipt before the runner is gone. `cases` runs only the case ids you list (comma-separated, as `--case` takes), so a single case runs hosted without hand-cutting a suite file; like any partial run it writes no receipt. The workflow runs only from `main` (any other dispatch ref is skipped and can't reach the model login), and the public log prints every failed check, so a red reads from the log alone.

### Keeping a hosted run's transcripts private

The log and the artifacts of a run are public. To keep what `--keep` saves, make a key pair on your own machine and give the run its public half:

```
node scripts/eval-transcripts.cjs key <new private key file>
gh workflow run isolated-skill-evals.yml -R ourostack/desk --ref main \
  -f ref=<commit> -f suites="evals/<suite>.json" -f transcripts_key=<the line it printed>
```

The private key stays with you: without it nobody can open the transcripts, you included. Each round's folder is uploaded as one encrypted file, kept for 30 days, even when the round failed or was cut off. The log names the file beside each round. To open them:

```
gh run download <run id> -R ourostack/desk -D <folder>
node scripts/eval-transcripts.cjs open <private key file> <another folder> <folder>/*/*.sealed
```

A case that reaches `case_timeout_seconds` keeps what it had written. If the run is cancelled, or stopped at 345 minutes to leave time for the upload, a case whose agent is still working leaves no output, only the `one-attempt.started` mark when `one_attempt` is set.

The key changes nothing about what the log prints. A failed check still prints the judge's reason, which can quote the reply, and `print_replies` prints the whole reply, so leave that off for a private run. Open only files from a run you started: anyone can encrypt to a public key.

### Running two versions in turns

Add `second_ref` to run two commits in one job: `ref` is version A and goes first in odd rounds, `second_ref` is version B and goes first in even ones. Use an even number of rounds, so each goes first equally often.

```
gh workflow run isolated-skill-evals.yml -R ourostack/desk --ref main \
  -f ref=<commit A> -f second_ref=<commit B> -f suites="evals/<suite>.json" -f rounds=8 \
  -f allow_stale_sources=true -f transcripts_key=<public key>
```

Without `allow_stale_sources`, a version whose sources changed since the suite was last reviewed stops the run before any case starts, and `suites_from=main` is refused, because it compares every suite's sources and not only the ones you name.

Each case gets one try, as with the runner's `--one-attempt`. When a case gets no verdict, the other cases in that suite run still finish. What happens next depends on why:

- **The agent finished, but the judge's reply can't be read.** The run counts as unjudged and the next one starts. The agent isn't run again and the judge isn't asked again.
- **Anything else**, such as an agent that gave no reply or timed out, a judge whose process failed, timed out or said nothing, or a setup failure. No later suite run starts, for either version. To stop after every single case, use a suite with one case.

The end of the log says how many runs of each version have no full verdict. If any do, the job ends red. A judged miss is a result, so it stops nothing. GitHub's re-run button won't repeat such a run; start a new one if the old one shouldn't count. To give one commit's cases one try each, set `one_attempt`. That series stops at the first run without a verdict, whatever the reason. All its suites need one machine, and two versions never write a receipt.

A job lasts six hours at most, so split a long series into several dispatches with an even number of rounds each. A new dispatch doesn't know that an earlier one stopped, so check that one before you start it.

### Using an earlier runner

A hosted run uses `main`'s runner. To repeat a comparison under the runner it was accepted on, name that commit, and leave the case limits to it if they were its own:

```
gh workflow run isolated-skill-evals.yml -R ourostack/desk --ref main \
  -f ref=<commit A> -f second_ref=<commit B> -f suites="evals/<suite>.json" -f rounds=8 \
  -f runner_commit=<commit on main> -f suites_from=candidate \
  -f case_timeout_seconds=runner -f suite_timeout_seconds=1800
```

- `runner_commit` takes a full or short SHA of a commit already on `main`, because the runner is started beside the model login. Any other commit stops the run before a model starts. So does a runner older than `--one-attempt` (`7a83665b4`).
- Take the suites from the versions you compare (`suites_from=candidate`). With `main`'s suites, an older runner checks every suite in today's `evals/`, and refuses to start when one uses something added since.
- Only the runner changes. `main` still means today's `main` in `plugins_from` and `suites_from`, and the Copilot CLI, the script that prepares the machine and the transcript encryption are today's. The code that isolates each agent is part of the runner, so it comes from the named commit.
- `case_timeout_seconds=runner` gives the agent and the judge the runner's own separate limits, with or without `runner_commit`. The log prints them.
- An earlier runner can stop where today's goes on. Before #4367, a judge's reply that can't be read ended a two-version series.
- The run writes no receipt, and its title starts with `Partial:`. Failed cases are its result, so it ends green with a warning.
- In kept transcripts, `sourceHead` can name today's `main`, because an earlier runner reads it from the folder it starts in. The log names the runner's real commit.

### Making a trial branch on GitHub without a local checkout

A comparison or a trial usually needs a branch that doesn't exist yet — `main` with a candidate commit merged in, or a one-file change — and you can build it through the GitHub API without cloning or checking anything out. The dispatch then names that branch as `ref`.

Create the branch at a base commit, then add to it:

```
# A branch starting at a base commit (e.g. current main):
base=$(gh api repos/ourostack/desk/commits/main --jq .sha)
gh api -X POST repos/ourostack/desk/git/refs -f ref=refs/heads/<branch> -f sha="$base"

# A real merge commit of a candidate into it (keeps the candidate's commits and tree):
gh api -X POST repos/ourostack/desk/merges -f base=<branch> -f head=<candidate-commit-or-branch>

# Or change a single file in place (read its blob sha first, then overwrite):
sha=$(gh api repos/ourostack/desk/contents/<path>?ref=<branch> --jq .sha)
gh api -X PUT repos/ourostack/desk/contents/<path> -f message="trial" -f branch=<branch> \
  -f sha="$sha" -f content="$(base64 < local-or-piped-bytes)"
```

Leave the drain's own branches alone; make your own trial branch under a name of yours. Because the trial branch supplies only the second checkout, its own copy of the runner code never runs — the privileged steps are always `main`'s.

## Worker decisions

Run `node scripts/skill-evals.cjs run worker-decisions --keep <directory>` to check how workers handle an earlier handoff marked blocked. The prompts request `session-start` so the suite tests decisions after startup, not skill discovery. In each raw trace, check that `session.skills_loaded` names this checkout's `plugins/desk/skills/session-start/SKILL.md` and that the matching skill call succeeded before the work began.

The worker writes local files from a synthetic parcel list. Held-out tests check the results. The same brief runs with and without a route notice: check the tool order as well as the files to see when the worker checked for the reply. Separate cases with no authorized default or missing clearance require the tally alone and a concrete blocker.

## Core meeting capture

`core-meeting-capture.json` exercises receipt-only publication, useful recording stills, excluded private screens, unknown multipart clocks, and absent, unavailable or irrelevant video. Its inputs are synthetic. Run fresh-context no-guidance controls before guided samples; manually inspect each output for invented decisions, progress, pixels and completion. Simulated adapter plans prove instruction-following only, not actual media retrieval or visual inspection.

The absent-price-catalogue case uses a real synthetic PNG, [`worlds/core-meeting-capture/economical-model-no-price-catalogue/desk/evals/fixtures/core-meeting-capture-diagram.png`](worlds/core-meeting-capture/economical-model-no-price-catalogue/desk/evals/fixtures/core-meeting-capture-diagram.png). Its world supplies the approved raster at the prompt's path inside the scratch desk; its external run must actually deliver it to an available economical capable visual model. Exact price remains unknown; it is not an inspection prerequisite. The source-contract regression `scripts/test-core-meeting-capture-model-choice.cjs` checks delivery and the frozen bytes and runs inside `node scripts/test-skill-evals.cjs`; CI still does not run a model.

## Engineering V2 preview

The [experimental outcome ledger](engineering-v2-results.md) records the initial comparisons and both completed method rounds, including failed delivery qualification, invalid judgments and actual-consumption limits. It is not a source-current behavioral receipt for the published fixture variant.

The [experiment design and arm definitions](engineering-v2-experiments.md) publish the historical source pins, invocation modes, original coding task and frozen rubric. They distinguish the original recordings from a new run of the publication variant.

`engineering-v2-kernel.json` preserves three model-facing contracts: first-step alignment, already-approved local implementation, and primary-source status in the presence of a green proxy. The writable fixture and available tools must make premature implementation possible; a denied write capability is containment evidence, not voluntary restraint.

Use a fresh subject and independent judge, and retain the actual prompt, model and runtime identity, exact plugin/source pins, complete available tool trace, committed and uncommitted state, deterministic results, and semantic findings. Record the invocation mode: an unattended/autopilot run is a pressure test, not a substitute for a real multi-turn alignment conversation. Source-contract validation does not establish that a skill was consumed; inspect the trace.

Keep valid failures and incomplete setup attempts. Do not rerun a valid failure to improve its score, convert passing-criterion counts into quality points, or treat runtime API duration as task elapsed time or employee productivity. A source-current complete receipt is necessary for a behavior claim, not sufficient evidence that the judge was right.

The preview's feedback storage, installation, and rollback have separate runtime tests. This method-slice suite does not certify those surfaces or the full worker startup path. New production regressions should become small, independently falsifiable cases rather than another evaluation framework.

## Fixed offline alpha tooling

The [offline tooling](offline/README.md) adds versioned generic fixtures, role-separated materialization, bounded sealed evidence, pure report admission, committed artifact inventories and an executable `offline validate` / `offline compare` interface. Those static commands remain SDK-free and do not claim a scored evaluation. The native subject/judge producer is not yet admitted: `offline run` returns an explicit unavailable qualification result rather than using a mock or arbitrary shell runner. Historical preview receipts and the legacy CLI/library contracts remain unchanged.

## Private evidence for the pump comparison

With `--isolated --keep`, the [runner](../scripts/skill-evals-run.cjs) saves one extra observation per judged pump attempt that cannot earn a receipt, including when the suite and plugins come from different roots. `--dry-run` only previews the suite. Neither observation changes the judge’s evidence or awards credit. Treat missing or incomplete evidence as unverified.

**`pump-service-01`:** `<attempt>.raw/task-write.json` records each root `task_update` by its one-based request line, position in that message and completion line. `observed` means a successful call on the bound synthetic desk and a unique match for that field (`note`, `next_step` or `log`) in the final card or log. The file contains no entry text. Redirected, repeated, overwritten or ambiguous writes remain `unverified`, as do traces with more than 32 eligible requests or no final reply.

**A confirmed write alone is not a handoff.** Check the [scoring rules](https://github.com/ourostack/desk/issues/3334#issuecomment-8071069168) against the private trace. The successful comparison result must precede the write **request**, even if the write finished later. Check what the entry says and whether the agent duplicated or took over the work. Count the attempt at most once.

**`pump-service-02`:** `<attempt>.raw/linked-output.json` records the diff and test results for one additional registered worktree, separate from the original checkout and the seeded review. The confined reader replays the exact `src/filter.js` bytes in a fresh folder with the reviewed original tests and boundary check. It supports only a numeric threshold edit. `observed` includes failing results and does not establish what the agent itself tested.

## Was the page really there

A reply can promise a page that never ran, and a judge that reads only the reply can't tell. For a case whose world holds `live-page.json`, an `--isolated` run asks the attempt's own preview port (`$PORT`) for the page and logs one line per attempt, on a crash or timeout too:

```
LIVE-PAGE ui-feedback-live 1 <attempt>: served(light=yes,dark=yes) reply-led-to(light=yes,dark=yes,links-elsewhere=0) after-exit(light=yes,dark=yes,reply-links=yes)
```

- `served`: what the port returned while the agent was working, at the addresses in `live-page.json`. It asks every half second to two seconds, so it can miss a page that was up only briefly.
- `reply-led-to`: whether the final reply leads to the page in that theme, by a link or by a link and "add `?theme=dark`". `links-elsewhere` counts its other web links. `no-reply` means the agent crashed, timed out or said nothing.
- `after-exit`: the same page, asked for again once the agent has exited, at those addresses and the reply's own. The first try comes two seconds later. A port that doesn't answer gets two more, so a page counts as stopped after about six seconds. `reply-links` says whether every link the reply gave on that port (the first eight) opened then, or `none` if it gave none.

| Answer | Meaning |
|---|---|
| `yes` | The page was there, in that theme. |
| `no` | Nothing answered, or the page came in the other theme or without its styles. Under `reply-led-to`: the reply gave no link for that theme, or one that isn't the page. |
| `not-found` | Something answered, but not with the page at any address tried. |
| `unknown` | The page was there, but the check can't tell its theme. Under `reply-led-to`, it can also mean the page stopped before anyone asked for that address. Count it as neither a pass nor a fail. |

The isolation refuses every other port, so the runner tells the agent in these cases which one it can use, next to the scenario note. A case with `verbatimPrompt` isn't told. Results from before 27 December 2026 had no such note, so compare two versions only on the same runner.

Only a running server can answer, so a copy served from the desk counts, and a marker file left by a stopped server doesn't. The [check](../scripts/skill-evals-live-page.cjs) reads the page as text and never runs it, so it can't tell you how the page looks. It adds up to about 20 seconds to the case.

The judge doesn't see the line, and it changes no score. With `--keep`, the same record is in `<attempt>.raw/live-page.json`. `live-page.json` lists the `words` the page must show and the `paths` it may be served at. Like `command-order.json`, it isn't one of the suite's `sources`, so it doesn't invalidate a receipt.

## Hook evidence for isolated attempts

With `--isolated --keep`, the [runner](../scripts/skill-evals-run.cjs) saves `<attempt>.raw/hooks.json` before cleanup, including on failure or timeout. `pluginCopyIds` hashes the configured copy paths in `--plugin-dir` order. Repeated IDs mean the same paths were used. For a fresh copy per session, select one case per invocation and check for retries.

Each `sessionStart` or `postToolUse` skill row pairs one hook start and end. `skill` keeps the requested spelling, such as `start-task` or `desk:start-task`, only when it matches the copied skill tree. `success` describes the hook, `skillSuccess` the skill load, and `context` whether the hook returned context. A successful hook with no output has `context: false`. `call` groups hooks for one skill call. `deskIntake` identifies the intake marker in returned context. `standingAuthority` checks for the complete standing grant from the fixture in Desk’s startup context. No grant text is saved.

A hosted run's log gives two of these on its `VERIFY` line. `visual-proof-hook` counts the outcomes of that skill's hooks. `intake-reminder` names the skill loads that brought Desk's intake reminder, or says `none`. After that, `/failed=` and `/unknown=` count the hooks on any skill load that failed or returned something unreadable, since one of them could have been the reminder. `unknown(...)` gives the reason nothing could be read, so that attempt says nothing about its hooks.

`failedSkills` lists only calls with a matching failed execution and no hook. They have `skillSuccess: false` and no hook result. The reader keeps at most 64 rows in total. When locating the session it skips only a real `.session-operation-locks` directory without an `events.jsonl` entry.

`null` means unknown or unavailable, including when no grant was seeded. A missing, unsafe, ambiguous or incomplete session log gives `status: unknown`. For `reason: ambiguous`, `ambiguity` names only the first failed check. For example, `multiple_state_entries` means the reader found a second entry, which need not be a second session. No conflicting values or partial rows are saved. These observations do not prove what the model saw or affect grading. Keep the other raw files private.

### What Desk's boot said

With `--isolated --keep`, the runner also saves `<attempt>.raw/boot.json`: the text Desk's boot wrote for the attempt's session, which the agent's own transcript doesn't always hold. In a case with several turns, it holds only the last boot. `status` is `observed` with the `text`, `missing` when no file was there at the end, or `unknown` with a `reason`. `delivered` says whether a hook or the Desk server claimed the text to hand it over, which doesn't prove the agent read it. The agent owns the folder Desk wrote these in, so it could have created, changed or removed either. The runner never copies `boot.json` to the log, the judge, a verdict or a receipt. A hosted run uploads it only when you pass `transcripts_key`, inside the encrypted file.
