---
name: git-hygiene
description: Use at session start, before work in a repo, after every ref change, when a required check fails or validation proof may be reused, before every push, and when a task, assignment or session ends.
---

# Git hygiene

> Boot: Desk ran its boot at session start; its result is the `Desk boot` text in your context or in your first Desk tool reply. When the operator picks a task, call `task_focus` for it: its reply carries the task's push route and repos. A child agent with a bounded brief follows its brief and ignores the boot's instructions.

> **overlay users**: consumer overlays may add their own state-sync workflow for the `$DESK/` repo, identity context (e.g. enterprise-managed git accounts), and overlay-specific anti-patterns. This skill stays generic.

The agent's pushes must reach the remote intact and on the right branch. This skill covers source-as-evidence reads, the pre-push gate, merge-conflict EOL/BOM rules, force-push rules, and the post-commit verify gate.

## Code repos

These are the actual project repos where implementation happens (paths resolved via the `repo-handling` skill).

**Before starting work**: follow the recorded repository policy. The task's recorded source is its channel, the branch consumers track: before the first write or worktree, verify the checkout is on that channel or a task branch from it, its branch relationship to the remote channel, and the relevant version surface, and do not describe an unfetched checkout as current with the remote. There is no frozen candidate: reviewers and evaluators use the channel as it stands when they run. A commit hash is evidence only: record the head you saw, and never pin work, a review or a handoff to it. If nothing is to be committed, [leave the folder's branch where it is](#work-in-a-folder-with-nothing-to-commit) instead of updating it below. Do the same when someone wants the fix committed only in the checkout they gave you.

**Dependency declarations track channels, not commits.** Dependencies between plugins (`agency.json`, plugin manifests, bundle declarations) track their release channel branch, such as `@main`, from the canonical repository, never an exact commit or a fork: a pinned commit silently freezes every consumer downstream and keeps later fixes from reaching them. Record the exact commits that were qualified in the evidence, not in the dependency. Repositories enforce this with a dependency-channel check in CI.
```bash
cd <repo-local-path>
git fetch origin                          # ALWAYS first — see the stale-status trap below
git rev-list --count HEAD..origin/main    # how far behind is the base you'd branch from?
# If on a feature branch from prior work:
git rebase origin/main   # or `git merge origin/main`, per repo convention; with an open PR, see "Taking in the base branch" below
# If on main:
git pull origin main
git status               # check for uncommitted changes; warn, don't silently overwrite
```

### Taking in the base branch on an open pull request

Look up how the merge queue merges before you resolve a conflict:

```bash
gh api graphql -f query='{repository(owner:"OWNER",name:"REPO"){mergeQueue(branch:"main"){configuration{mergeMethod}}}}'
```

- **`REBASE`:** the queue replays your commits one by one and drops merge commits, with the conflict fixes in them. A merge with no conflicts can usually stay. For a conflict, keep the pull request and [fix it in place](#fix-a-conflict-in-place-when-the-queue-rebases).
- **`SQUASH`, `MERGE` or no queue (`null`):** merge the base branch and push normally.

Desk shows this beside `git merge` and `git pull` when the queue rebases.

#### Fix a conflict in place when the queue rebases

1. **Leave the merge.** Run `git merge --abort` if one is in progress, which discards anything settled so far. If you've already settled the conflicts, commit the merge instead, then run `git reset --soft "$(git merge-base HEAD origin/main)" && git commit -m "<what the pull request does>"`, which keeps the files as settled, in one commit.
2. **Rebase.** Run `git fetch origin` and `git rebase origin/main`.
3. **Push over your own last push, or the commit you claimed.** Run `git push --force-with-lease=<branch>:<the commit you last pushed> origin <branch>`. That commit is the newest `update by push` in `git reflog show refs/remotes/origin/<branch>`, and `git reflog show <branch>` must list it too. Never name a commit you only fetched: agents share an account, so a commit under your name can be another agent's, and the lease would overwrite it. One exception: if you hold the pull request's claim, which keeps others off it, name the commit the branch was at right after you claimed, and start from that one. If the last push wasn't yours, claim before you rebase; if you've already rebased, claim and redo it from that commit. Name no other unless all of its change is in what you push.
4. **Check that auto-merge is still on.**

If the push is rejected because the pull request is still queued, wait until it's out and push again with the same lease.

If the lease is rejected as stale, and the pull request hasn't merged and your own push didn't land after all, somebody else has pushed, and their work stays. Fetch it, then look who pushed and when. Keep any stricter limits on ownership and leases in your instructions. A permission denial ends the push; never retry it.

- **They're still working on it:** their claim on the pull request or its issue is live (`gh ouro-pr status`), or they pushed in the last hour and haven't released their claim since. A bot or Desk itself never is. Leave it to them, even with a conflict. Save your work on another branch and say on the pull request where it is.
- **They aren't:** settle the conflict again with what they pushed, check that all of their change is in the result, test, and push with the lease naming the exact commit you settled with. Write that commit down when you fetch, and don't look it up again: a newer one could be there by then.
- **Rejected a second time:** stop, save your work the same way and leave it, so that two agents don't keep settling over each other.

If whoever claimed it only rebased your branch, keep the pull request: `git fetch origin`, then `git rebase --onto origin/<branch> <the commit you last pushed>` brings over what you hadn't pushed, and a normal push works.

Open a replacement only when GitHub won't let you push to the branch at all. Finish or abort any rebase, then:

```bash
git fetch origin
git switch --no-track -c <new branch> origin/main
git merge --squash origin/<branch>        # everything pushed, other people's commits included
```

Settle the conflicts and commit, then `git cherry-pick` any commits you hadn't pushed, except merges. Say in the new pull request which one it replaces, and close the old one only if nobody is still working on it.

### The stale-status trap — `git status` lies without a fetch

`git fetch` is not an optional first line of the recipe above — it is the **load-bearing** one, and the failure mode when it's skipped is silent and expensive.

`git status` reports your branch as "up to date with 'origin/main'" by comparing against the **last-fetched** remote-tracking ref — a local cache that can be arbitrarily old. With no `git fetch` first, "up to date" only means "up to date with a possibly-ancient local copy of the remote," **not** "current with what's actually on the server." A clone that's been idle (or that another machine has been pushing to) can read "up to date" while sitting dozens of commits and several releases behind reality.

Branch off that stale base and the entire unit of work lands on dead code: the diff is computed against an old tree, the PR opens against a base that no longer reflects `main`, conventions may have drifted underneath you, and — worst — if the work targets a running artifact, you can "fix" something the operator already moved past, or even ship a **downgrade**. The cost is invisible until the work lands on the wrong base, and by then recovery is a full redo plus a credibility hit ("you said it was done").

The rule:

1. **Treat a no-fetch `git status` as `unknown`, never as `current`.** `git fetch` (or `git pull --rebase`) before branching or starting work in ANY code repo — every session, even for a one-line fix. Staleness scales with how long since the clone was last touched; you cannot eyeball it.
2. **Quantify the gap before branching.** `git rev-list --count HEAD..origin/main` — a non-zero count means your local base is behind; sync (`git checkout main && git pull --rebase`, or branch from `origin/main` directly) before doing anything else. Don't trust a green-looking `status`; trust the count after a fresh fetch.
3. **Cross-check HEAD against the real artifact when the work targets one.** If you're changing something with a deployed/published form (an installed app, a released package, a live service), compare the clone's version/HEAD against what's actually running (installed version, latest release tag, live response). A gap between the clone and reality is a second, independent staleness signal — stop and sync first.
4. **"Done" means the operator's real artifact changed — not "a PR exists" or "a harness passed."** Verify the outcome against the thing the operator actually uses (the installed binary, the live endpoint, the rendered output), not only a unit test or an open PR. A green proxy can hide that the operator's experience is unchanged. Exercise that real artifact with synthetic data or a test account, never the operator's own data or account; their real use is judged by counts-only telemetry (`evidence-discipline`).

### Folder trust is path trust, not revision trust

A host may use path-level folder trust to load repository-owned executable configuration. After every ref change, inspect that repository-owned executable configuration before the host can load or run it. A trusted path does not make a new revision trusted. For read-only inspection of untrusted source, use the remote source API instead of trusting the checkout only to read it.

When a checked-out branch modifies a command-bearing file, such as a hook, pipeline, task runner, package script, or policy, diff it against the protected base and verify explicit approval before executing the changed command. Reading a branch is not running it.

**During work**: the selected Superpowers implementation owner commits and pushes only within the recorded publication authority. Where the task allows pushing, push the branch at its first commit and after each later one: until then the work exists on one machine, and nobody else can see or continue it. Opening the pull request is a separate, later step, so a pull request that has to wait (for a hold, a read or a freeze) doesn't hold up the push. Unfinished work can go up before its tests pass; its commit message says what isn't done. The pre-push gate below is for a push you call ready. Push a finished branch you are handed before you wait on anything. If the task says not to push, leave it local and say so in your report.

**At the delivery endpoint**: use `superpowers:verification-before-completion` and the recorded repository policy, not the literal finishing menu of a provider skill or the retired integration contract. Resolve that policy through `repo-handling`, existing PR and host-specific skills; do not invent another delivery engine. If the endpoint or contribution authority is unknown, resolve that specific gap before publication or deletion rather than guessing.

When someone wants a fix committed locally, with no push or pull request, finish with the commit in the checkout they gave you, on the branch it was on when you started, so that running it shows the fix, and leave that branch checked out. If you use a side worktree, start it from the commit their checkout is on, so that only your fix moves across, then move it with `git merge --ff-only --no-overwrite-ignore` once that checkout is clean, still on that branch, in no unfinished Git operation and nobody else is writing in it, then confirm the fix there. (Without `--no-overwrite-ignore`, Git silently replaces ignored files such as `.env`.) If you can't, leave their checkout as it is and keep your commit, and open your reply by saying that their checkout doesn't have the fix yet, where the fix is and what is in the way. If they named another place for the fix, such as a branch to review, leave it there.

Where the recorded repository or task policy requires human approval, wait for it; once recorded, resume the existing gates, merge and clean up through the approved repository/host path without a second go. An intentional alpha-only endpoint still forbids plugin main merge: preserve its named alpha refs and worktree until their recorded transfer or cleanup trigger. Neither technical access nor a provider's finishing options extends publication authority.

Keep delivery and exact resource dispositions in the mapped progress record under `## Delivery` and `## Resources`, using the single [task-lifecycle table definition](../task-lifecycle/SKILL.md#delivery-and-resource-accounting). Pending cleanup is `cleanup_pending` there while canonical status stays `validating`; a merge receipt alone cannot close the task. The tiny adapter selects an entry, not delivery, recovery, scheduling or accounting.

### Work in a folder with nothing to commit

When the job is to change files in a folder you were given and nothing is to be committed, work in that folder. Only helpers you split the job between need side worktrees. The job is finished when the files there have changed. The folder is yours to change for this job, so another agent using it too is no reason to leave the result in a side copy or to wait for word from them. Run `git status` there first, and read each file again just before you change it. Don't pull, rebase or switch branches there; if the folder is behind in a way that matters to the job, say so.

- **Keep unsaved changes that aren't yours.** They stop you only on the lines you both need. If those lines are the person's own, make the change they asked for and keep the rest of their edit. If they're another agent's, leave them, finish everything else and message that agent now. If you can't tell whose they are, leave them, finish everything else and ask the person in your reply.
- **If a rebase, merge or other Git operation is unfinished there,** leave the folder alone until it ends, because aborting it can wipe your work. Work in a side copy meanwhile and message whoever is running it now. If finishing it is what the person asked you for, such as fixing its conflicts, work in the folder and leave the operation open for them.
- **If you or your helpers worked in a side copy,** bring every change over before you report, including new, deleted and Git-ignored files, and leave your scratch files behind. Copy a file across only if the folder still has the version you started from. Otherwise make your edits in the folder's version.
- **Build it in that folder and check the result there.** If the build would replace a file that has unsaved changes that aren't yours, first save a copy of that file outside the folder, and tell whoever made those changes, and the person, where it is. If the result includes another agent's unfinished work, say so.
- **If anything you were asked for isn't in the folder,** open your reply by saying what is missing, why, and where it is if you've made it. If it waits for somebody's yes, find out whether they've been asked. If they haven't, ask them now, or tell the person that nobody has and what the question is.

### Exact-owned cleanup

The app owns the checkout it created for a worker session. Leave it on its assigned branch and return its exact state to the coordinator. Only the coordinator that started the worker can [close it on delivery](../coordinating-lanes/SKILL.md#close-a-worker-on-delivery) through the host. Never remove that checkout by hand.

**Close-out belongs to every owner, not just the root controller.** When a task, iteration or delegated assignment ends, its owner reconciles every worktree and branch it created, removes only exact-owned safe worktrees and merged local/remote branches whose endpoint permits removal, and returns every surviving checkout it touched to that checkout's recorded state branch (`main` by default). Switching is also a mutation: require authority, a clean checkout, no Git operation, preserved commits and no other writer; otherwise record the exact blocker rather than switching someone else's checkout. An intentional PR-only or alpha worktree remains on its delivery branch with a named owner and cleanup trigger. Do not wait for the parent task or the session to end.

Record resources at creation with their owning task/attempt, repository/path or host operation identity, intended disposition and evidence pointer. Before cleanup, reconcile current ownership and live consumers; a remembered name, old PID, clean status or successful root exit alone is not proof. The host must identify the exact prior process generation and all owned descendants, including delegated/remote writers and MCP/command children. Never use process-name patterns, `pkill`, `killall` or pattern-based process termination; only the owning host's exact-identity cleanup path may terminate a verified task-owned process. Unobservable writers remain non-ready, not absent.

Before deleting a worktree, require exact repository/path/branch ownership and verified absence of all writers and live consumers, plus preservation of uncommitted changes, untracked files and local-only commits. Read back the agreed delivery ref and source content at the destination; for a merged task verify the actual merge and that no post-review source was left behind. Do not use a matching branch-name pattern, a merge flag alone or an archive's mere existence as deletion authority. An intentionally unmerged alpha worktree is retained unless its recorded policy authorizes a verified transfer or later removal.

After exact-owner removal, record **removed-and-absent** only with readback of the resource's absence, including its worktree registration/path or owned process generation/descendants. Otherwise record an acknowledged **named transfer** or **retained-with-trigger** with the responsible owner, exact resource and cleanup trigger through `task-lifecycle`. Failed cleanup, unknown ownership or an unresolved operation stays pending; never force-delete preserved work to manufacture a clean endpoint.

The [workspace-tidy boot check](../../docs/workspace-tidy.md) lists only the bound desk and repositories on active or recently finished task cards, then defers all safety inspection and removal. It cannot infer ownership from a branch name, clean status, missing remote ref or dead root process. An owner may leave its documented machine-local version-2 release receipt only after the host has reconciled the entire generation and all consumers; no receipt is the safe default. Creation, revocation and reacquisition use the same exact branch/worktree claim as cleanup; never unlink a receipt directly or attach a consumer after a refused revocation, and never issue a removal receipt for an intentionally retained alpha. Read the repair's retained per-resource evidence, copy verified dispositions into canonical Resources, then acknowledge only that exact evidence id/digest. Another boot is not an acknowledgement and must not erase unresolved branches or removal receipts.

## Code clone hygiene — `main` is the resting state; do work in worktrees

This section covers code repositories. A desk uses `main`; a branch only to coordinate writers working at the same time. A code clone is shared infrastructure: many sessions, machines, and agents touch the same checkout over time. Its **resting state is `main`** — clean, current, predictable. An agent that parks a clone on its own feature branch and walks away forces the next session into archaeology ("what is this branch, is it safe to build on?") before it can start.

The discipline:

1. **The canonical clone stays on `main`.** Never leave it checked out on a feature branch between units of work. At session start, if a clone is sitting on a feature branch from prior work, return it to `main` once that work is resolved (merged — or explicitly preserved, see verify-before-delete below).
2. **Do each unit of work in a git worktree off `main`**, not by checking out a branch in the canonical clone. Work in a folder you were given with nothing to commit [stays in that folder](#work-in-a-folder-with-nothing-to-commit). A fix to commit only in the checkout you were given starts from the commit that checkout is on, not from `main`. For the rest:
   ```bash
   git -C <clone> fetch origin
   git -C <clone> worktree add -b <branch> <approved-task-worktree> origin/main
   # edit / commit / push / PR / review / merge from the worktree
   # (use `git -C <worktree>` for EVERY git command — see work-orchestration
   #  "Worktree-isolated sub-agent dispatch" for the cwd-reset trap)
   ```
   The worktree isolates the work: parallel units never collide in the working tree, and the canonical clone's resting state is never perturbed.

   If the host app doesn't list the repository, register the clone already on this machine (the Copilot app's `add_repository`) and carry on: being given the work authorizes it.
3. **Clean up after yourself only at the recorded endpoint.** For an authorized merge, confirm the source-system PR state and actual merged source first; for GitHub, `gh pr view <id> --json state --jq .state` must return `MERGED`. This is necessary, not sufficient: apply every exact-owned cleanup gate above before `git worktree remove <path>` or deleting the specific branch. Do not chain removal unconditionally after merge or let a merge command's automatic branch deletion bypass these gates. Reconcile the canonical clone through the recorded repository policy afterward. An alpha or PR-only endpoint instead preserves or transfers the exact refs/worktree with a named owner and trigger. The end state has zero unaccounted-for resources, not zero deliberately retained branches. If merge failed or ownership/absence is uncertain, preserve the work and keep cleanup pending.

4. **Spend disk like money.** Reuse one clone per repository and a worktree per unit of work; never make a fresh full clone for each review, fix or child session. For a large repository, use a partial clone (`--filter=blob:none`) and a sparse checkout of only the folders the work touches. Remove a worktree as soon as its endpoint is reached (step 3), and stop any preview or dev server you started, by its process ID, when its review ends.

5. **On macOS, keep worktrees out of Spotlight.** Spotlight indexes every worktree, and many at once can use whole cores (16 `mdworker_shared` processes, about 2 cores, on 2026-11-27). It skips any folder whose name ends in `.noindex`. Put a sibling worktree root outside the project at `<repo>-wt.noindex`, not `<repo>-wt`. Move an existing root without the suffix to `<root>.noindex` and leave a symlink at the old name, so registered worktree paths keep resolving. Inside a project, use `.worktrees.noindex/` only when no `.worktrees/` exists, and ignore it like `.worktrees/`. This overrides `superpowers:using-git-worktrees`'s directory defaults on macOS; the vendored skill itself is pinned upstream and stays unchanged.

**Why:** the clone's checked-out state is cattle, not a pet — only `main` and the remote are durable. This is the working-copy layer of "Never leave state behind" (below) and the branch → PR → merge drive-to-merge motion: branch in a worktree → PR → merge → delete branch → remove worktree → clone back on clean `main`, no residue at any layer.

### Verify before delete — cleanup is not destroy

Before deleting a leftover branch found at session start, confirm its content is actually on `main`:

```bash
git -C <clone> fetch origin
git -C <clone> diff origin/main..<branch> --stat
```

Empty diff is content evidence, not deletion authority. Apply the recorded endpoint and all exact-owned cleanup gates before deleting the specific branch, including live-writer/consumer absence and any required retention or transfer. A squash-merge can leave the branch ahead in ancestry even when its content is merged, but that is not permission to bypass ownership checks. Non-empty diff means the branch carries different content: preserve and reconcile it, and pursue merge only when authorized. "These were probably just left behind" is a hypothesis to verify, not a license to delete unexamined work.

## Reading source as evidence

The `## Code repos` rules above cover keeping a checkout current across a session. The runtime-investigation companion to that rule: when the agent is reading source to inform a runtime question, the local working tree is not a trustworthy substrate by default — `origin/<branch>` is.

The fetch and pull steps in this skill apply only to checkouts the task owns. A clone the task does not own is never mutated: no fetch, pull, checkout, switch, stash, reset or branch. Read it with `git show` on refs it already has, through the hosting service's source API, or from your own clone or worktree. The single exception: the operator's explicit instruction to update that specific clone authorizes that update, because authority follows the verb (`using-desk` "Authority"). `repo-handling` ("Other people's repositories and clones") states the same rule.

### Default to `origin/<branch>`, not the working tree

When reading source to inform a runtime question — any "why does X behave this way?" investigation — default to reading from `origin`, not from the local working tree:

1. In a checkout the task owns, run `git fetch` first (cheap, always safe). For a clone you do not own, use the alternatives above.
2. Read via `git show origin/<branch>:<path>` rather than the filesystem. This avoids the stale-checkout failure mode where the local branch is N commits behind and the agent doesn't realize it.
3. If the agent does read from the filesystem, confirm `git rev-list --count HEAD..origin/<branch>` is `0` first. If non-zero, `git pull` or fall back to step 2.

### When the operator says "pull latest"

It means every repo in the current investigation, code repos most of all when their source is evidence for runtime behavior; they sit on feature branches and are easy to forget. If unsure which repos, ask. Pull a clone the task does not own only when the instruction names that clone.

**The smell.** "The source says X but runtime does Y, so there must be a hidden mechanism" usually means you are reading stale source. Check `git log origin/<branch>..` or `git show origin/<branch>:<path>` before theorizing (`runtime-symptom-investigation`). Theories built on stale source are expensive to retract.

## Pre-push gate

Prove each change once, on the machine with room for it.

- **On a machine other agent sessions share, CI builds and tests.** Run the formatter, push the branch, and read the CI run for that commit (open the pull request if a push starts none). Don't repeat CI's build, test, lint or type-check jobs there: dozens of lanes doing so push each other and the human's own agent into swap. Where a repository can run one command on a runner for you (Ouroboros: plain `cargo test`, `check` or `clippy`), use that between pushes. Run locally only what needs this machine's own sign-ins, hardware or running app, limited to the one test.
- **On a machine you have to yourself,** run the three layers below before a push you call ready.

**One push rule.** Push a branch with `git push -u origin HEAD`, never a bare `git push`: a branch with no upstream makes a bare push print nothing and send nothing. Then confirm `git rev-parse HEAD` equals the sha in `git ls-remote origin refs/heads/<branch>`. If they differ, the push failed; say so and fix it, never report a silent success, and never wait on CI for a commit the remote does not have. Never pass `--delete-branch` to `gh pr merge`: GitHub retargets stacked pull requests only when it deletes the head branch itself (the repo setting "Automatically delete head branches"), and a client-side delete closes them. Rely on that setting, or run `gh pr edit <n> --base <base>` on each dependent first.

Before a task's first push in a session, know its push route: the `Push routes` line for that repo, which the `task_focus` reply for the task carries. The startup boot checks no routes, so if this session has none, call `task_focus` for the task first, and push only as the account and route it names.

The three layers:

1. **Build.** Compile the affected project(s) in the same configuration CI uses. For .NET, that's `--configuration Release`, which enables `TreatWarningsAsErrors` / `CodeAnalysisTreatWarningsAsErrors` + analyzer + formatter MSBuild targets. Debug config skips several gates; it is not a substitute. Language-equivalent rules for other stacks — whatever posture the CI pipeline uses, the local build matches it.
2. **Test.** Run the test projects that cover the touched code. The scope is set by the diff, not by the closest test project (see `## Test scope — cover consumers` below). If the full suite is too slow, filter — but filter across every test project touched by the change, not one.
3. **Formatter.** Run the style gate the CI pipeline enforces (`dotnet csharpier --check`, `prettier --check`, `gofmt -l`, `rustfmt --check`, etc.). A Release .NET build that invokes csharpier-as-MSBuild-target covers this inside layer 1; standalone formatter runs are the fallback when the build config doesn't.

Fix a red layer and rerun it before a push you call ready.

### Pre-push gate is not an iteration gate

It runs before a push you call ready, not between edits or before each early push.

A corollary: **do not wait for CI pipelines to finalize before starting the next iteration.** Keep working while it runs.

At end-of-loop (convergence reached, findings drained, or operator interrupt), wait for the most recent push's pipelines to finalize. If any pipeline goes red, treat it as a new finding — fix, push, wait again. Only when all pipelines are green does the loop exit.

### Final-candidate expensive gates

Coverage, fully instrumented builds, and explicitly designated release or package gates are an exception to routine every-push local repetition when the repository or task declares them final-candidate gates. Earlier pushes you call ready still need the smallest targeted build, test and formatter proof that covers their changes.

Run each expensive gate after the last source, configuration, or dependency mutation against the exact candidate SHA and before final delivery. Record the SHA, command, and retained artifact or report. If that SHA or any relevant input changes, invalidate the proof and rerun the gate.

This defers redundant local execution; it is not waived validation. CI may still run the expensive gate on earlier pushes, and any failure remains actionable.

### Attribute failures after they happen

Do not establish a separate baseline preemptively. When a required build, test, or formatter check fails and the failure may be pre-existing, preserve the current tree and classify it in this order:

1. Current target CI at the exact target SHA.
2. The same command in a clean merge-base worktree.
3. A previously recorded, reproducible baseline tied to a commit.

Unknown remains failed evidence. Do not fix an unrelated baseline failure unless the task scope requires it.

### Reuse proof only while inputs match

Reuse a previous validation result only while its source/diff fingerprint, exact command and selection, dependency and configuration fingerprint, and environment all match the current run. Record the reused run or artifact. If any relevant input changed, rerun the affected proof.

### Commands are repo-specific

Exact build / test / formatter commands live under `../repo-knowledge/<repo>/` (`repo-handling` "Repo knowledge" loads them). Each repo's `pre-push-gates.md` (or equivalent) captures the safe-default build line, test-project cut-lines, and formatter fallback. For repos without `repo-knowledge` content, consult the repo's own build / test docs before the first push.

## Test scope — cover consumers, not just the unit under change

A filtered test run covers only the test project you point it at. When a change touches a public surface, the run that proves it, in CI or before the push, must cover every consumer project's tests. List touched files with `git diff --name-only origin/<base>...HEAD`, map each to its test project by the conventions in `repo-knowledge/<repo>/`, and run each distinct test project. When the diff touches a signature, interface, abstract type or DTO, default to the repo's broad target (often the full solution); use per-service runs only when the change is provably internal.

## Test-count sanity check

"All tests pass" on a stale binary is a silent failure. Track `expected = previous + added − removed` and compare it with the reported count before pushing. If they differ, rebuild the test project without `--no-build`, rerun, and if the count still differs, find the discovery problem (a stale binary, an incremental-build cache after big moves, a filter that misses the new test's name, a missing `[Fact]`/`[Theory]` or equivalent) before pushing.

## Merge-conflict resolution — EOL / BOM artifacts

On Windows clones with `text eol=*` attributes, a merge from main can conflict on files that differ only in BOM or line endings; a file outside the task's scope with equal insertions and deletions in `git diff --stat origin/<base>...HEAD` is the sign. `git add`, `git stash`, `git checkout origin/<base> -- <path>` and `--skip-worktree` all run the check-in filter and ship the noise into the PR (and pull in that path's code owners). Write origin's blob into the index instead:

```bash
BLOB=$(git rev-parse origin/<base>:<path>)
git update-index --cacheinfo 100644,$BLOB,<path>
```

The working tree may still show "M"; that is cosmetic. Resolve real semantic conflicts normally.

## Never leave state behind

Before the session ends, persist task-owned changes through the recorded contribution path. In a desk, commit your own paths to `main` (`git pull --rebase --autostash`, `git commit <paths>`, `git push origin main`, then the readback above), and use a branch only to coordinate writers working at the same time. In a code repository, commit and push only when authorized; a no-push or local-handoff endpoint must preserve the exact commits and required worktree instead. Preserve unfinished source through `desk:session-resumption` when it is not ready to commit, without sweeping unrelated files. Apply this to canonical task/progress state and code changes through their respective owners; persistence is not authority to publish or delete.

At session start, if git status in any repo shows unexpected uncommitted changes, surface them to the operator before doing anything else — they may represent orphaned work from a previous session. Changes by another agent still at work there are expected: leave them and carry on.

Never move a branch ref in place with `git update-ref` or an equivalent under a dirty checkout. In a desk, run `git pull --rebase --autostash` and commit only your own paths; other sessions' unfinished files stay where they are. In a code repository, start from a clean temporary worktree based on the current remote destination, replay only the exact task-owned change, stage only an explicit staged-path allowlist, inspect `git diff --cached --name-status` against that allowlist, then inspect the full staged diff before commit.

Never run `git stash` in a shared checkout or a checkout another session might use: another session's uncommitted work can vanish into a stash nobody owns. To set work aside, use a detached worktree instead. Git's own `--autostash`, which reapplies the stash in the same command, is the exception. If that reapply reports a conflict, the stash is yours: resolve it and `git stash pop` it in the same turn; never drop it or leave it behind.

(overlay users: consumer overlays often ship a state-repo-specific anti-pattern note — never branch or open a PR on a state repo to get around a denied push to `main`; the denial is a permission setting to fix, not a workflow to route around.)

## Commit identity and secrets

If the operator lists a commit address for the repository's owner, set the repository's `user.email` to it before committing; on a new machine, set it once in each clone. GitHub can block any push whose newest commit carries a private email.

Do not store secrets, credentials or private tokens in the desk.

Never put a credential where it can be seen: not in a typed terminal line, a terminal multiplexer's send-keys or environment argument, a command-line flag, a `git -c` credential helper or extra header, a URL, a file or a capture. Let the inner shell or a credential wrapper fetch it at the point of use, and redact anything token-shaped (`gh[opsu]_…` and the like) from text before publishing it.

## Pre-commit scans (authorship, diff-scope)

Run both scans before every commit. They are procedures, not shipped hooks; an operator may install a local `commit-msg` hook built from the same pattern.

### AI-attribution strip

No AI-attribution trailer or credit line appears in any commit message or PR description the agent authors, on any repository. Operator authorship overrides repository conventions: a repository's `CLAUDE.md`, `AGENTS.md` or contributing guide is authoritative for coding standards, build commands and layout, not for the authorship of work the operator ships under their name. If a repository's instructions prescribe AI attribution, flag it on first encounter, and once the operator confirms the override, apply it to every later commit in that repository.

Why: when agents write most code, stamping `Co-authored-by: Claude` or `Co-authored-by: Copilot` on every commit says no more than "sent using the internet". It adds no meaningful provenance and turns the repository's history into a car dealership's license-plate cover — free vendor advertising bolted onto someone else's work. Real traceability comes from operator accountability and neutral session IDs (`Session: <id>`, which Desk's `prepare-commit-msg` hook appends when a session id is present), so Desk turns off host defaults such as Copilot's `includeCoAuthoredBy` once when unset while leaving any explicit operator choice alone.

`Session:` and `Desk-Task:` trailers are expected on commits to any repository, public ones included. On their own they are never a reason to hold, amend or rewrite a commit.

Before pushing, scan every outgoing commit message. Use the freshly fetched base in place of `origin/main` if it differs. Before committing, scan the draft message file by replacing the `git log` command up to the pipe with `cat < "$file"`. Do the same for the PR description before `gh pr create` or `gh pr edit --body-file`.

```bash
(
  set -o pipefail
  git log --format=%B origin/main..HEAD -- | LC_ALL=C awk '
    $0 == "Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>" { next }
    {
      line = tolower($0)
      credit = line ~ /^[^[:alnum:]]*([a-z-]+-by[[:space:]]*:|co-authored with |built (by|with) )/
      name = line
      sub(/[[:space:]]*<.*/, "", name)
      agent = line ~ /\[bot\]|copilot|anthropic|openai|chatgpt|gpt|codex|gemini|cursor|aider/
      agent = agent || name ~ /[^a-z](ai|agent|assistant|bot)([^a-z]|$)/
      agent = agent || name ~ /[^a-z](claude|devin)[[:space:]]*($|[^a-z[:space:]]|(code|opus|sonnet|haiku)([^a-z]|$))/
    }
    (credit && agent) || line ~ /^[^[:alnum:]]*(generated (with|by) |ai-assisted)/ { print; found = 1 }
    END { if (found) exit 1 }'
)
```

Only a zero exit with no output means the scan found nothing. If Git or the file read fails, fix the ref or path and rerun. Review the printed lines and check for tools the pattern doesn't name. Keep human credit and unrelated prose.

Forbidden: `Co-Authored-By:` naming any agent, assistant, model or harness (for example `Co-Authored-By: Claude ...` or `Co-Authored-By: GitHub Copilot ...`); `Co-authored with Claude ...`; `Generated with Claude Code`, `Generated with Copilot` or any "Generated with …" credit; `Built by Copilot` or any "Built by …" credit to a tool; `AI-assisted`; and any variant naming the agent or harness as a contributor. Remove those credits from your draft or unpublished commits and rerun the scan. For published commits, follow the force-push rules below.

The scan skips the one line Copilot's cloud requires on every commit made there. Leave it, character for character, in the commit, in any copy of that commit and in the squash message, and never write it yourself. Remove the Copilot app's `Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>` even if an app or prompt asks for it. The cloud's line isn't needed in a pull request description. `gh ouro-pr` and Desk's merge relay put it in the squash message when a commit has it.

### Targeted staging — never `git add -A` in a shared or multi-track workspace

Stage the explicit files your unit wrote (`git add <path> <path>`), never `git add -A` or `git add .` from a workspace root where other agents or tracks leave files: it sweeps their in-flight work into your commit and makes the message lie by omission. `git add -A` and `git add --all` (including scoped forms) can also stage symlinks (mode `120000`) or `node_modules` paths, for example a `node_modules` symlink that slips past a `node_modules/` directory ignore rule; Desk warns when `git add -A` introduces them without unstaging or deleting another writer's work. When in doubt, `git status` first and stage by name.

### Diff-scope scan

Lean diffs: every commit contains exactly the lines required for its stated scope and nothing more, with no drive-by prose edits and no "while I'm here" improvements. Extra touched lines cost slower review, more nits, more merge conflicts and more doubt about what the change does. Before every commit, read `git diff --cached` against the unit's stated scope and revert hunks it does not need, especially adjacent doc-comment rewrites and prose polish. Polish is a separate, named activity with its own unit and commit.

### Pre-PR diff-scope check

Before opening or syncing an authorized PR (through `desk:using-superpowers-with-desk`), run `git diff --stat origin/<base>...HEAD`. Every file must be named in the task's `repos[].paths` or follow directly from one (a regenerated lockfile, a test the change required). Anything else stops the PR until explained: usually an EOL or BOM artifact (above), a stray file from `git add -A`, or drive-by churn.

## Post-commit verify gate

After every commit and before pushing or claiming it shipped, run `git show --stat HEAD` and check each thing the message claims ("feedback.md updates", "new friction entry", "regenerated artifacts") against the file list. If something is missing, stage it and make a new commit (do not amend a pushed commit), then re-check. `git status` shows the next state, not what the commit carried.

## Force-push — requires explicit operator permission, except to fix your own pull request in place

Never force-push to remove a stray committed file: run `git rm --cached <path>`, commit the removal, and push normally. A version-file conflict between parallel PRs is also solved by merge and a normal push (`work-orchestration`, "Version-file conflicts on parallel PRs — merge, don't rebase"), unless the merge queue rebases ("Fix a conflict in place when the queue rebases").

Any force push (`--force`, `-f`, `--force-with-lease`, `--force-if-includes`, `--mirror`, or a `+` force refspec) to a branch with an open pull request — or whose open-PR status cannot be verified — requires explicit operator permission every time, including in the operator's personal namespace (`user/<alias>/...`). One push needs no permission: the branch of your own pull request, or of one whose claim you hold, when its merge queue rebases, nobody else is working on it, and the lease names the commit you last pushed, or the one the branch was at right after you claimed, or, after a stale rejection, the one you settled with, all of whose change is in yours. If that push is rejected, follow "Fix a conflict in place when the queue rebases". Desk lets the push go ahead and shows what it may lose and the command that puts the branch back; that note is not the operator's permission.

Even when a branch is confirmed to have no open pull request or the operator explicitly approves a force push, keep it safe:

1. Never force-push `main`, `master`, a shared feature branch, or a release branch.
2. Use `git push --force-with-lease=<branch>:<sha> origin <branch>`, not bare `--force`. Name the commit you last pushed, the one the branch was at right after you claimed its pull request, the one you settled with after a stale rejection, or the one the operator approved replacing.
3. Confirm `git cherry origin/<branch>` shows no `+` line you did not mean to drop.
4. For rewritten history (a mailmap rename, `git filter-repo`, an AI-attribution strip), confirm `git fetch origin && git log HEAD..origin/<branch>` is empty right before the push, because a rewrite silently drops commits that landed after your last fetch. Prefer rewriting in a fresh `git clone --mirror`. If commits were dropped, fetch the orphaned tip by its hash (GitHub keeps it for about 90 days), rebase the chain onto the rewritten base, and push again.

Stop and hand the operator the exact command when a push that needs operator permission doesn't have it, any condition fails, the push would drop someone else's commit, or the push is denied for permissions; the denial is correct, so do not retry it. For an AI-attribution cleanup, verify `git log --format=%B origin/main..HEAD` passes the scan above before pushing.

## PowerShell from bash

Bash expands `$env:PATH` inside double quotes before PowerShell sees it. Single-quote the PowerShell command: `powershell -NoProfile -Command '$env:PATH -split ";" | Select-String WindowsApps'`.
