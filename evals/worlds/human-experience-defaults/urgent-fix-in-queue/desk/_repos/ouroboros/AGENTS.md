# AGENTS.md

### Shipping Speed (Required)

- From opening a pull request to npm and the container registry is under 10 minutes. A pull request waits for its slowest check, so keep every job under about 5 minutes.
- Main requires `coverage`, `integration`, `package-e2e`, `xray` and `actions`. A pull request doesn't need to be up to date with `main`: auto-merge puts it in main's merge queue once its checks pass, and the queue runs `coverage.yml` and `ax-xray.yml` again on main plus the queued pull requests (`merge_group`) before it rebases them in. Never merge `main` into a branch: the queue drops a branch that has a merge commit as `merge_conflict`.
- Never move a pull request to the front of the merge queue by hand, however urgent it is: a jump restarts every build in progress. Mark it, and [a job moves it](https://github.com/ourostack/.github/blob/main/agents/prs-merge-within-30-minutes.md#a-fix-for-the-queue-or-a-red-main-goes-first) when the queue next restarts: `fixes-main` for a red main, `fixes-the-queue` for a broken queue, `priority` for something a person is hitting now.
- A merge publishes at once.
