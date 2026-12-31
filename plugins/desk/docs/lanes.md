# Finished lanes

A lane is an agent session (Claude, Codex, Copilot or Agency) working in its own Git worktree. A lane that has finished its work and still runs holds memory for nothing. On a small host, a few dozen of these make it page. `lanes plan` lists every lane on this host that is finished and may end, and every lane it leaves alone, with the reason and what to do. It ends nothing and removes nothing. The only thing it changes is the remote-tracking refs, which it updates with `git fetch`.

```sh
node <state>/ouroboros-skills/desk/drains/run.mjs lanes plan                 # cards from the desks in keepers.json
node <state>/ouroboros-skills/desk/drains/run.mjs lanes plan --desk ~/desk   # or name the desks
```

`run.mjs` is the [runner that needs no checkout](issue-drains.md#a-runner-that-needs-no-checkout), and `<state>` is `$XDG_STATE_HOME` (otherwise `~/.local/state`). The command works on macOS and Linux. On Windows it can't read a process's working folder, so it ends nothing and says so. The code is in [lanes.js](../mcp/src/runtime/lanes.js).

## When a lane is finished

A merged pull request proves the code landed, not that the lane finished: its agent may still be mid-turn or have steps left. So a lane may end only when there is positive proof that its work is finished and nothing in it is unsaved. If a signal is unknown, missing or errors, the lane is held. A held lane is listed with the reason and what to do. An idle timer is never proof.

**The proof that it finished is a card.** One or more cards name the lane, each with a `worktree:<path>` row in its Resources, and each of them:

- is read from what its desk pushed: `git fetch`, then the desk's upstream. A card only on origin is found, and a `done` that was committed but never pushed doesn't count;
- has status `done`, with every step delivered or dropped;
- matches the desk's copy on disk, if there is one.

A lane no card names holds, whatever its pull request says. Its agent records `worktree:<path>` on its card and marks the card done when the work is finished. If any desk can't be read, no lane ends.

**Then nothing in it may be unsaved:**

- **Its processes.** Exactly one agent session runs in the worktree. No other process works in it or has a file open there (desk #2931). That rules out a dev server, an editor or a drain target. If Desk can't read the folders of a process you own, it holds every lane unless it can confirm the process exited. On macOS it checks a missing process ID directly, without sending a signal. On Linux a zombie holds nothing once it has no other threads. A worker thread can still have files open after the main thread exits. If `ps` leaves out a process that was running throughout the read, no lane is judged. Run the plan again.
- **Its Git state:**
  - no merge, rebase, cherry-pick, revert or bisect is in progress;
  - `git fetch` succeeded;
  - `git status` shows nothing, untracked files included;
  - HEAD is on a branch, not ahead of its upstream;
  - no stash names that branch, or names no branch.
- **Its pull requests.** None from its branch is open, and the last one didn't close without merging. If the last one merged, it merged the branch's current head. The branch tip is compared, not `main`, so a squash merge passes, and a commit made after the merge holds the lane.
- **Its commits.** Every commit on HEAD is on a remote, or the last pull request merged exactly HEAD.

**It reads lightly, for hosts that are already paging** (desk #2681 and #2997). Desk takes two snapshots three seconds apart so a brief visit from `git status` doesn't hold a lane. Each snapshot runs `ps` once. On macOS, `lsof` lists open files and `pgrep` lists process IDs before and after the read. Linux checks `ps` against `/proc`. Worktrees are found from their `.git` files without starting Git. A desk takes four Git commands. Git and gh run only for a lane a pushed done card names: `git fetch` and `git stash list` once per repository, then `git status`, one `git rev-list` and one `gh pr list` per lane.

## Bugs this is built against

Desk and shepherd have archived sessions they shouldn't have. `lanes plan` is built so that none of these can happen again:

- **shepherd #25: unlanded work was committed and pushed on the way out.** The plan never commits or pushes.
- **shepherd #45 and #1155: sessions were ended for being idle or because memory was short.** Idleness and memory pressure are never proof here.
- **shepherd #49 and #101: an archive ended a drain target.** desk #2931 was a similar case: an archive moved a folder that live tooling was reading. Any process in the worktree other than the one agent session holds the lane.
- **shepherd #74: a session with uncommitted changes was archived.** A tree that isn't clean holds the lane.
- **desk #2680: a "done" status was only on disk.** The card is read from what its desk pushed, and every step must be settled.
