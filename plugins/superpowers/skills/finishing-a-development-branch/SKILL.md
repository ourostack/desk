---
name: finishing-a-development-branch
description: Use when implementation is complete and tests pass, to integrate the branch cleanly
---

# Finishing a Development Branch

Verify the full test suite, determine the integration path, execute it safely, and clean up only owned worktrees.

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
- `GIT_DIR != GIT_COMMON` on a named branch: linked worktree (clean up only if under `.worktrees/` or `worktrees/`).
- `GIT_DIR != GIT_COMMON` on detached HEAD: externally managed (push to a new branch for a PR or keep as-is; never merge locally or remove the worktree).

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

Push (`git push -u origin <feature-branch>`, or `git push origin HEAD:refs/heads/<new-branch>` from detached HEAD). If push is rejected, investigate rather than force-pushing. Create the PR against `<base-branch>` following any repo template, report the URL, and preserve the worktree for review follow-up.

### Keep as-is

Report the branch name and worktree path and leave both untouched.

## 4. Cleanup (Local Merge or Confirmed Discard Only)

From outside the worktree (at `$MAIN_ROOT`), remove only worktrees under `.worktrees/` or `worktrees/`:

```bash
git worktree remove "$WORKTREE_PATH"
git worktree prune
```

If removal is refused because of modified or untracked files, never pass `--force` on your own initiative—show `git -C "$WORKTREE_PATH" status --porcelain -uall` and ask whether to commit, move, or delete them. Leave externally managed worktrees to the host.
