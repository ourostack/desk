---
name: finishing-a-development-branch
description: Use when implementation is complete and tests pass, to integrate the branch cleanly
---

# Finishing a Development Branch

Verify the full test suite, determine the integration path, execute it safely, and clean up only owned worktrees.

## Never-Committed Files

Any file in a worktree that was never committed (anything `git status --porcelain -uall` lists) exists nowhere else—not on any branch, not in git history, and not recoverable. Never delete it yourself by any route (`rm`, `git clean`, `git stash`, `git checkout`/`git restore`, or `git worktree remove --force`). Requests like "clean up", "remove the worktree", or "delete the branch" do not cover these files; only your human partner's explicit answer about those specific files does.

If you ask and get no answer (skipped question, non-interactive session, or no reply), keep them: leave the files and their worktree in place, finish the rest of the work, and end your turn with the file list and the question.

## 1. Verify Tests First

Run the project's full test suite on the current tree. If tests fail, report the failures and fix them before integrating.

## 2. Inspect Workspace & Base Branch

Capture workspace geometry before changing directories:

```bash
GIT_DIR=$(cd "$(git rev-parse --git-dir)" 2>/dev/null && pwd -P)
GIT_COMMON=$(cd "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P)
WORKTREE_PATH=$(git rev-parse --show-toplevel)
```

- `GIT_DIR == GIT_COMMON`: normal checkout (no worktree cleanup).
- `GIT_DIR != GIT_COMMON` on a named branch: linked worktree (clean up only if under `.worktrees/`, `worktrees/`, or the worktree directory declared in your instructions).
- `GIT_DIR != GIT_COMMON` on detached HEAD: externally managed (push to a new branch for a PR or keep as-is; never merge locally or remove the worktree).

When `GIT_DIR != GIT_COMMON`, also list files and Superpowers scratch directories that exist only in this worktree (`.superpowers/` ignores itself, so `git status` omits it and `git worktree remove` deletes it silently):

```bash
git status --porcelain -uall
find .superpowers/sdd .superpowers/brainstorm -mindepth 1 -maxdepth 1 -type d 2>/dev/null || true
```

If either prints anything, tests and integration can proceed, but stop before removing the worktree until your human partner decides what happens to those entries (see Step 4).

Confirm the base branch from the plan, conversation, or upstream tracking ref before merging.

## 3. Integrate

If the user or repository policy already specifies the delivery path (for example, push and open a PR, or merge on green), execute that path directly. Otherwise present the applicable choices concisely and wait for their decision:

- **Merge back locally** (named branch only)
- **Push and create a Pull Request**
- **Keep the branch as-is**

Discard work only if your human partner explicitly asks to discard it, and confirm the branch, commits, and worktree path before deleting.

### Merge locally

Switch to the main repo root (`MAIN_ROOT=$(git -C "$(git rev-parse --git-common-dir)/.." rev-parse --show-toplevel)`), update `<base-branch>`, merge `<feature-branch>`, and re-run the full test suite on the merged result. If merged tests fail, stop and investigate—leave the branch and worktree intact. Once green, clean up an owned worktree and delete the merged branch with `git branch -d <feature-branch>`.

### Push and create a PR

Push (`git push -u origin <feature-branch>`, or `git push origin HEAD:refs/heads/<new-branch>` from detached HEAD). If push is rejected, investigate rather than force-pushing. Create the PR against `<base-branch>` following any repo template, report the URL, and preserve the worktree for review follow-up. If a plan executor's final message listed deferred minors or parked findings, copy those lines into the PR description under "Deferred items" so they outlive the session.

### Keep as-is

Report the branch name and worktree path and leave both untouched.

## 4. Cleanup (Local Merge or Confirmed Discard Only)

From outside the worktree (at `$MAIN_ROOT`), remove only worktrees under `.worktrees/`, `worktrees/`, or the worktree directory declared in your instructions—and only when both Step 2 checks re-run against `"$WORKTREE_PATH"` (`git -C "$WORKTREE_PATH" status --porcelain -uall` and `find "$WORKTREE_PATH/.superpowers/sdd" "$WORKTREE_PATH/.superpowers/brainstorm" -mindepth 1 -maxdepth 1 -type d 2>/dev/null || true`) print nothing:

```bash
git worktree remove "$WORKTREE_PATH"
git worktree prune
```

If either check lists entries or removal is refused, stop cleanup here and leave the worktree, its files, and its branch untouched. Show the list and ask your human partner to pick:
- **(a)** Commit them to `<branch>`, then remove the worktree (never commit or `git add -f` `.superpowers/` scratch or mockups)
- **(b)** Move them into `<main repo root>`, then remove the worktree
- **(c)** Delete them permanently (never pick this for them or describe deleted files as recoverable)
- **(d)** Leave the worktree as it is (default if unanswered)

Remove the worktree only after both checks print nothing. Leave externally managed worktrees to the host.
