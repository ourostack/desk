# Delivered lanes

A lane is an agent session (Claude, Codex, Copilot or Agency) working in its own Git worktree. A lane that has finished its work and still runs holds memory for nothing. On a small host, a few dozen of these make it page. `lanes plan` lists every lane on this host that is delivered and may end, and every lane it leaves alone, with the reason and what to do. It ends nothing and removes nothing. The only thing it changes is the remote-tracking refs, which it updates with `git fetch`.

```sh
node <state>/ouroboros-skills/desk/drains/run.mjs lanes plan                 # cards from the desks in keepers.json
node <state>/ouroboros-skills/desk/drains/run.mjs lanes plan --desk ~/desk   # or name the desks
```

`run.mjs` is the [runner that needs no checkout](issue-drains.md#a-runner-that-needs-no-checkout), and `<state>` is `$XDG_STATE_HOME` (otherwise `~/.local/state`). The command works on macOS and Linux. On Windows it can't read a process's working folder, so it ends nothing and says so. The code is in [lanes.js](../mcp/src/runtime/lanes.js).

## When a lane is delivered

A lane is delivered only when there is positive proof. If a signal is unknown, missing or errors, the lane is held. A held lane is listed with the reason and what to do.

The lane must first pass all of these:

- **Its process.** Exactly one agent session runs in the worktree, and no other process does. That rules out a dev server or a drain target.
- **Its Git state:**
  - no merge, rebase, cherry-pick, revert or bisect is in progress;
  - `git fetch` succeeded;
  - `git status` shows nothing, untracked files included;
  - HEAD is on a branch;
  - no stash names that branch.
- **Its pull requests.** No pull request from its branch is open.

Then one of these must prove the work delivered:

- **A pull request.** The branch's last pull request merged with the branch's current head. The branch tip is compared, not `main`, so a squash merge passes. A commit made after the merge doesn't match the head that merged, so the lane holds. A closed pull request that didn't merge holds too.
- **A card.** The branch has no pull request, and the lane is named by one or more cards. A card names a lane with a `worktree:<path>` row in its Resources. Each of those cards must meet all of these:
  - its status is `done`;
  - every step is delivered or dropped;
  - the card is committed in its desk.

  In addition, no commit on HEAD is missing from every remote.

  A card that names the lane and isn't done holds the lane even when its pull request merged.

Whichever proof applies, no commit on the branch may be ahead of its upstream.

## Bugs this is built against

Desk and shepherd have archived sessions they shouldn't have. `lanes plan` is built so that none of these can happen again:

- **shepherd #25: unlanded work was committed and pushed on the way out.** The plan never commits or pushes.
- **shepherd #45 and #1155: sessions were ended for being idle or because memory was short.** Idleness and memory pressure are never proof here.
- **shepherd #49 and #101: an archive ended a drain target.** desk #2931 was a similar case: an archive moved a folder that live tooling was reading. Any process in the worktree other than the one agent session holds the lane.
- **shepherd #74: a session with uncommitted changes was archived.** A tree that isn't clean holds the lane.
- **desk #2680: a "done" status was only on disk.** The card must be committed, and every step must be settled.
