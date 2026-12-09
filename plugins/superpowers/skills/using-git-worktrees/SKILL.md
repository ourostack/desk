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
SUPERPROJECT=$(git rev-parse --show-superproject-working-tree 2>/dev/null)
```

- If `GIT_DIR != GIT_COMMON` and `SUPERPROJECT` is empty, you are already in a linked worktree—do not create another. Skip to Setup & Baseline (note whether HEAD is a named branch or detached).
- Otherwise you are in a normal checkout (or submodule). Honor any declared workspace/user preference for worktrees without re-asking; if no preference exists, ask whether to create an isolated worktree.

## 2. Create Isolated Workspace

1. **Native tool first:** if your harness offers a native worktree tool (`EnterWorktree`, `WorktreeCreate`, `/worktree`, `--worktree`), use it so the harness tracks placement, branching, and cleanup.
2. **Git fallback (only when no native tool exists):**
   - Directory priority: declared user/workspace preference → existing `.worktrees/` → existing `worktrees/` → default `.worktrees/`.
   - For project-local directories, verify gitignore before creating (`git check-ignore -q .worktrees 2>/dev/null || git check-ignore -q worktrees 2>/dev/null`); if unignored, add to `.gitignore` and commit first so worktree contents are never committed.
   - Create: `git worktree add "$LOCATION/$BRANCH_NAME" -b "$BRANCH_NAME"`.
   - If sandbox permissions block worktree creation, report that clearly and work in place.

## 3. Setup & Clean Baseline

Run the project's dependency/build setup (`npm install`, `cargo build`, `pip`/`poetry install`, `go mod download`) when applicable, then run the project's baseline test suite before editing. If baseline tests fail, report the failures and ask whether to investigate or proceed.
