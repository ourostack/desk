---
name: using-git-worktrees
description: Use when starting isolated feature work or before executing a plan to verify or create a worktree
---

# Using Git Worktrees

Ensure work runs in an isolated workspace: detect existing isolation first, prefer native harness worktree tools, and fall back to manual `git worktree` only when no native tool exists.

## 1. Detect Existing Isolation

```bash
GIT_DIR=$(cd "$(git rev-parse --git-dir)" 2>/dev/null && pwd -P)
GIT_COMMON=$(cd "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P)
BRANCH=$(git branch --show-current)
START_HEAD=$(git rev-parse --verify HEAD 2>/dev/null || echo unborn)
SUPERPROJECT=$(git rev-parse --show-superproject-working-tree 2>/dev/null)
printf 'GIT_DIR=%s\nGIT_COMMON=%s\nBRANCH=%s\nSTART_HEAD=%s\n' "$GIT_DIR" "$GIT_COMMON" "$BRANCH" "$START_HEAD"
```

Keep `<START_HEAD>` visible in case a native tool creates a new worktree below.

- If `GIT_DIR != GIT_COMMON` and `SUPERPROJECT` is empty, you are already in a linked worktree—do not create another. Skip to Setup & Baseline (note whether HEAD is a named branch or detached).
- Otherwise you are in a normal checkout (or submodule). Honor any declared workspace/user preference for worktrees without re-asking; if no preference exists, ask whether to create an isolated worktree.

## 2. Create Isolated Workspace

1. **Native tool first:** if your harness offers a native worktree tool (`EnterWorktree`, `create_worktree`, `/worktree`, `--worktree`), use it (passing `<START_HEAD>` if it accepts a base ref or revision) so the harness tracks placement, branching, and cleanup.
   - **Work in the new worktree:** some tools move your session into it (`EnterWorktree`); others (`create_worktree`) leave you in your current checkout and return the new path. Run the base check, setup, and all work in that new worktree path.
   - **Verify the base commit** (skip if `<START_HEAD>` is `unborn`): a native tool may branch from the remote default branch and leave behind unpushed local commits such as a just-written plan. Run in the new worktree:
     ```bash
     if [ "$(git rev-parse HEAD)" != "<START_HEAD>" ]; then
       if git merge-base --is-ancestor HEAD "<START_HEAD>"; then
         git merge --ff-only "<START_HEAD>"
       elif ! git merge-base --is-ancestor "<START_HEAD>" HEAD; then
         echo "DIVERGED: worktree=$(git rev-parse --short HEAD) start=<START_HEAD>"
       fi
     fi
     ```
     If it prints `DIVERGED:` (or `git merge --ff-only` fails), stop and ask your human partner which commit to build on before resetting anything.
2. **Git fallback (only when no native tool exists):**
   - Directory priority: declared user/workspace preference → existing `.worktrees/` → existing `worktrees/` → default `.worktrees/`.
   - For project-local directories (skip if the selected directory is outside the repo, where `git check-ignore` exits 128), verify the chosen directory is ignored before creating (`git check-ignore -q "<project-local-worktree-dir>/"`); if exit 1, add it to `.gitignore` and commit first so worktree contents are never committed.
   - Create using a shell-safe variable name (avoid `path`, which shadows Zsh's `$PATH`):
     ```bash
     worktree_path="$LOCATION/$BRANCH_NAME"
     git worktree add "$worktree_path" -b "$BRANCH_NAME"
     cd "$worktree_path"
     ```
   - If sandbox permissions block worktree creation, report that clearly and work in place.
3. **Multi-repo plans:** if a plan touches multiple repositories, create a matching worktree in each repo with the same branch name.

## 3. Setup & Clean Baseline

Run the project's dependency/build setup when applicable (`npm install`, `cargo build`, `pip install -r requirements.txt`, `poetry install` only when `poetry.lock` exists or `pyproject.toml` contains `[tool.poetry]`, `go mod download`), then run the project's baseline test suite before editing. If baseline tests fail, report the failures and ask whether to investigate or proceed.
