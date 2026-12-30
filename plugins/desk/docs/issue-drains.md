# Issue drains

A drain watches one repository's issues. Desk records what changed without spending a model turn. By default, the runner delivers each wake to the named session. With [shared pickup](#shared-pickup), several agents can watch the repository and one takes each change directly from the poll. [How to work a drain](../skills/draining-issues/SKILL.md) is the skill; the code is [drains.js](../mcp/src/runtime/drains.js) and its [command line](../mcp/scripts/drains.js). The same runner also sends a coordinator's [scheduled prompts](schedules.md), runs [relays](relays.md) and turns [webhooks](webhooks.md) into wakes.

```sh
node <desk>/plugins/desk/mcp/scripts/drains.js poll      # record changes, print wakes
node <desk>/plugins/desk/mcp/scripts/drains.js ack ...   # report a wake's delivery (each wake carries the exact command)
node <desk>/plugins/desk/mcp/scripts/drains.js status    # one health line per drain, no poll
node <desk>/plugins/desk/mcp/scripts/drains.js why owner/name#123   # why each wake for that issue was made
node <desk>/plugins/desk/mcp/scripts/drains.js why --hold h7        # open issue waits for every part of h7
```

## Start an agent on whatever nobody is on

The drain above records what is already open without waking anyone. To start an agent on old issues as well as new ones, create a `waiting` label in the repository, put it on features that need a go, and add one [Orca](https://github.com/stablyai/orca) automation per repository:

```sh
orca automations create --name "Issues: owner/name" --trigger '3,18,33,48 * * * *' \
  --workspace path:/absolute/path/to/checkout --provider claude --reuse-session \
  --precheck 'found=$(gh api -X GET search/issues -f advanced_search=true -f q="repo:owner/name is:issue is:open -label:waiting -label:blocked (no:assignee OR updated:<$(date -v-1d +%F))" --jq ".items[].title") || exit 2; [ -n "$found" ] && echo "$found"' \
  --prompt 'You are the issue drain for owner/name. Use the desk:draining-issues skill, in a worktree of your own. Start with what hurts people most. Claim each issue as you start it, with `gh ouro-pr claim <number> --as name-drain`. Before leaving anything for a person to decide, look up the newest applicable instruction in desk_recall, product cards including archived cards, linked issues and the agent who talks with them. A later no, pause or scope change controls. Quote the requester on the issue with the source only while the request still applies, then build to that scope without asking again. If a decision genuinely remains, ask where they will see it, then label the issue `waiting`. Check the issues already labelled `waiting` the same way. Take prerequisite work only if confirmed free and authorized. Do the independent parts now within existing permissions, and say what you are doing even if access is denied; a denial grants no additional access. If only the need is public, post only that need. Separately name the authorized private audience and tell them what remains unsent, what access you lack, who can check ownership and post, and what work continues. For a local machine limit, try an allowed runner first. For every unfulfilled wait, keep the issue open, say what ran, what remains unverified, why and what another worker needs to do; name the follow-up owner and what ends the wait. Put `Look again by: YYYY-MM-DDTHH:MMZ` on its own line and the owner and ending condition on the next line. Use the required monitored label and read back the update and queue visibility, except for an everywhere hold. For an everywhere hold, use `blocked` only if this search excludes it and it cannot route pickup; for held release checklists, retain `waiting` only when it safely parks them from pickup. Preserve the review-only UTC `Look again by:` line and its next line naming what ends the hold and who checks; read it back without offering the work. Never trigger pickup or schedule held work. For other issues, use an authorized `needs-<capability>` label instead of `blocked` only when a machine limit is the sole obstacle and a capable runner searches this repository. Name the need and public runner role on the issue, leave it unassigned, set a UTC review and verify that runner can find it. Keep going until every open issue has someone on it or one of those labels.'
```

The search costs no model turn. The check exits 1 when it finds nothing and 2 when the search failed, so neither starts an agent, and the run's history shows GitHub's error. An assigned issue comes back after a day or two without activity. **Age never releases a claim.** Check the claim, existing work and writer before assigning anything. Carry on your own work and leave another drain's work with its owner. `date -v-1d` is the Mac form; on Linux use `date -d yesterday`. Orca keeps one session per repository, starts another if it closes, and skips a run while it is busy (`orca automations runs --id <id>` shows each one). Remove `waiting` to give the go.

To see what nobody is on, search GitHub issues for `(repo:owner/one OR repo:owner/two) is:issue is:open no:assignee -label:waiting -label:blocked`.

### When only another machine can finish

This exception applies only to independent searches like the one above. It does not apply to [shared pickup](#shared-pickup) or [ordinary dependencies](../skills/draining-issues/SKILL.md#who-is-doing-the-work-you-need). Keep `waiting` on held `see-it-working` release checklists when this automation uses it to park them out of the pickup search, so the next list can start; it is not a pickup offer. For other everywhere holds, use `blocked` only when this search excludes it and the label cannot route pickup. Keep the review-only UTC `Look again by:` line and the next line stating what ends the hold and who checks. Never start, offer, route or schedule the held work.

Do the work within your existing permissions and [try an authorized runner](../skills/draining-issues/SKILL.md#when-the-work-needs-a-different-machine) first. If another worker takes the rest, verify the claim. For other issues outside the release checklists, confirm that a runner allowed and able to finish the work actually searches this repository. If none does, the work is blocked for everyone: use `blocked` only when this search excludes it and the label cannot route pickup, explain what is missing, name the follow-up owner and what ends the wait, and [set a review time](#review-a-wait).

Only with a confirmed runner and permission to label the issue, use `needs-<capability>` such as `needs-mac-install` for that remaining step. In the same update, name the capability and the runner by its public role, without private machine identifiers. For example: “The Mac release runner can install version 5.2 and check printing a two-page invoice.” Leave the issue unassigned with a [UTC review time](#review-a-wait); put `Look again by: YYYY-MM-DDTHH:MMZ` on its own line and say on the next line what ends the wait and who will check. Verify the capable runner's search actually returns the issue. That runner claims it as usual and removes the label when the need is met.

To avoid a repeat wake every 15 minutes, exclude only that exact label on the machine that lacks the capability: add `-label:needs-mac-install` to its precheck. Never add that exclusion to a capable runner's search or the general inventory above. A machine without the filter still sees the issue. Use the existing schedule.

## A runner that needs no checkout

The `drains.js` poll and status commands refresh `drains/run.mjs` in the state folder below; `runtimes status`, `why`, `hooks list` and acknowledgement commands skip it. It is a copy of [drains-launcher.mjs](../mcp/scripts/drains-launcher.mjs), so the file at that stable path always matches the Desk that wrote it, and a new machine gets it from its first `drains.js status`. Refreshing the launcher is a private mutation, even when a status command leaves drain state untouched. The command's JSON names the installed path and its SHA-256 under `launcher`. A runner calls `node <state>/ouroboros-skills/desk/drains/run.mjs poll` instead of a path inside a Desk checkout.

**When upgrading from a launcher without callback tracking, refresh it before the first poll.** The old `run.mjs` can delete a needed release before it installs its replacement. An older schedule poll can also discard an outstanding offer. Pause all runners sharing the drain folder and let them finish. Upgrade Shepherd first, then use a Desk release that ships the launcher and schedule producer together. From that release, run `node <desk>/plugins/desk/mcp/scripts/drains.js status` directly with the runner's home and `XDG_STATE_HOME`. Check that `launcher.path` names the expected `run.mjs` and `launcher.sha256` matches the updated `drains-launcher.mjs`. Resume only after every runner uses that launcher. Avoid poll and status commands from older Desk installations: they can put the old launcher back.

Before a schedule poll or acknowledgement, `run.mjs` checks the selected copy's `mcp/package.json` for `"scheduleReceiptProtocol": "desk-schedule-v1"`, including when it falls back to a cached or saved copy. `schedule-held` means it could not verify support and left schedule state alone. `launcher-downgrade` means the command could reinstall an older launcher. Retry with the updated release. Commands such as `why` still work.

The launcher asks at most once a minute which commit `ourostack/desk`'s `release` branch is at. A commit it does not have yet is cloned (shallow, only `plugins/desk`) into a folder of its own and renamed to `releases/<commit>/`, so runners that find a new release together each make a whole copy and the first rename wins. Even with a local source, each clone gets its own Git objects. Runners execute that copy with `DESK_DRAINS_RELEASE` set to its commit. Its code stays unchanged. Before printing wakes, the launcher records which callbacks need that copy. A later refresh removes unused copies only after their runners finish and their callbacks have matching receipts. A pending or blocked Shepherd offer still keeps its own copy, even after delivery lands. `prune-held` in stderr and `resolve.log` explains missing receipts, incomplete records and older copies without tracking. A missing record never counts as a receipt.

One confirmed delivery of an issue wake settles every release's callback for it, because the wake's ID names the exact events. The repository, session, files and message must all match; only `causeState`, which describes the last read, may differ. The other releases stay for one more day, in case a runner is still working through what they printed. If the events changed or landed before the runner reported back, the reply says `over`, and only the callback that ran is settled. Events held back for another read aren't over. A failed delivery settles none.

If several releases offered the same scheduled wake, the original receipt alone never frees another release. Shepherd must explicitly retire each blocked offer it never attempted. The launcher checks every retired offer against the original schedule and its exact callback before removing that copy. A [legacy run retired without delivery credit](schedules.md#give-up-one-legacy-run-without-delivery-credit) can release only its exact legacy callbacks. A partial or ambiguous retirement keeps the copies.

If the fetch fails and the launcher has a usable copy, it runs that copy and reports its commit to stderr and `resolve.log`. With no usable copy, it tries the newest `plugins/desk@release` entry in Agency's plugin cache (`~/.local/agency/plugins/cache/cache_index.json`, then `entries/<dir_name>/mcp/scripts/drains.js`), then the last path that worked (`last-good-script`); with none of them it exits 1.

When `git clone` fails, one line in stderr and `resolve.log` gives Git's exit status when available, any recognised cause and the fallback. The clone diagnostic leaves out paths, credentials and unrelated warnings. If Git cannot find `git-remote-https` even after trying its other helper directories, check `GIT_EXEC_PATH`. `drains.js` needs `git` on the runner's PATH for its own release cache.

## Config and state

Both live in Desk's state folder, `$XDG_STATE_HOME/ouroboros-skills/desk/drains/` (else `~/.local/state/…`), on the machine that runs the poll. The config names real repositories and sessions, so it is never committed. `--config` and `--state` point the command elsewhere.

`config.json`:

```json
{ "drains": [
  { "repo": "owner/name", "session": "<session id>", "account": "<gh login>", "ignoredBodyTrailers": ["Active-at"], "ignoredLabels": ["agent:drain"], "ignoreLabels": ["^waiting:"], "ignoreComments": [{ "author": "some-bot[bot]", "match": "^Routine report" }] }
] }
```

For a named session, only `repo` and `session` are required. `session` is opaque to Desk: the runner decides what it means. By default, `account` picks the saved `gh` login; without it the active account is used. A runner without a saved login can [use GH_TOKEN](#run-without-a-saved-github-login). `everySeconds` (a whole number, 60 or more) polls a busy repository no more often than that; the launcher's own cadence applies without it. An invalid entry fails the command with the reason; it is never dropped, because a dropped drain would stop watching its repository.

`state.json` holds, per repository, the revision last recorded for each issue, the events not yet delivered, and the last poll, wake and error. The first poll records existing issues without treating them as new. [Explicit handoffs](#carry-on-before-taking-new-work) and [overdue reviews](#review-a-wait) still count. A closed issue's record is kept for 30 days, so one that returns unchanged is not new. A repository dropped from the config loses its state.

## Shared pickup

Use this when whichever agent notices a change can take it. **Stop the named drain and reconcile waiting work first.** Give each observer a new, private state file and a dedicated journal clone. Use the same authorized GitHub account, filters and trusted journal origin everywhere.

Desk offers work in `pickups` but does not start a worker. [Shepherd can start one worker per pickup](#deliver-pickups-with-shepherd), or a [worker can take it directly](#take-a-change-or-recover-a-lost-reply). A runner that only delivers `wakes` will leave work unclaimed.

Initialize once, outside the poller, after verifying there is no prior history for this queue. With the [work journal](../mcp/src/factory/work-journal.js), set `card` to `issue-pickup:github.com/<lowercase-owner>/<lowercase-repo>` and `repo` to a journal clone. Check that `await createWorkJournal({ repo, card }).swap(null, { schema: "desk.issue-pickup/1", card, seeded: false, seen: {}, issues: {} })` returns `true`. Save the full commit ID as `initialCommit`. Protect the journal ref against deletion and rewrites.

Before joining, get the latest verified commit ID from an existing observer or independent backup and set `trustedCommit` to it. On a new queue it can equal `initialCommit`. A fresh clone cannot detect a rollback past changes nobody has pinned. Replace `session` with `pickupJournal` in the drain entry:

```json
{ "repo": "example/widgets", "account": "maintainer",
  "pickupJournal": {
    "clone": "/absolute/path/to/journal-clone",
    "origin": "https://github.com/example/shared-journal.git",
    "initialCommit": "0123456789abcdef0123456789abcdef01234567",
    "trustedCommit": "abcdef0123456789abcdef0123456789abcdef01"
  }
}
```

### Run without a saved GitHub login

Set `"useGhToken": true` beside `"account": "maintainer"` in **that drain’s entry**, for either shared pickup or a named session. Supply the user token as `GH_TOKEN` in the runner’s environment, never in the config, command or journal URL. Leave `GITHUB_TOKEN` unset. On Windows, use only one spelling of `GH_TOKEN`.

`poll`, `poll --pickup-receipts` and `poll --resume` use the same setting. Each time the drain polls, Desk checks the token’s login with GitHub before offering work, even a pending wake. A missing, ambiguous, refused or different user’s token stops that drain without trying a saved login. An installation token cannot identify a user. Check `errors` and retry with the configured account’s user token. If GitHub refuses that check because the token’s hourly limit is used up, only that drain pauses, until the limit resets or `GH_TOKEN` changes.

**Git signs in separately for the journal.** For a GitHub HTTPS journal on a token-only runner, use the GitHub CLI’s `!gh auth git-credential` as the sole credential helper for `https://github.com` in the dedicated clone, with no competing authorization headers. Give the runner the same `GH_TOKEN` for polls and acknowledgements. It needs read access to the watched issues and read and push access to the journal. Desk does not configure Git or save the token. If Git has no sign-in the journal accepts, the poll reports `work_journal_sign_in` and offers nothing. Fix the sign-in and poll again before looking for damage in the journal. If Git can’t reach the journal or gets no answer in time, the poll reports `work_journal_unreachable`, offers nothing, and the next poll tries again.

### Deliver pickups with Shepherd

Before enabling pickups on each observer, check that [Shepherd's resident watch](https://github.com/ourostack/shepherd/blob/main/README.md#run-it-always) is running. Installing the CLI alone schedules nothing. In that observer's Copilot app, check that `owner/repo` matches exactly one registered repository with a ready local checkout. Otherwise the observer can win a pickup but fail to start its worker.

**Keep named wakes and shared pickups in separate Desk configs, state files and runners.** Put the Desk entry above in the `drains` array of `pickups.json`. Shepherd won't poll that config unless every drain has a `pickupJournal`.

On each observer, add this runner to `runners` in `~/.config/shepherd/wakes.json`. The file needs `"enabled": true`. Substitute absolute paths to that observer's [Desk launcher](#a-runner-that-needs-no-checkout), pickup config and private state file. Shepherd runs the command without a shell.

```json
{
  "name": "pickups",
  "command": ["node", "/Users/you/.local/state/ouroboros-skills/desk/drains/run.mjs",
              "poll", "--pickup-receipts",
              "--config", "/Users/you/pickups.json",
              "--state", "/Users/you/pickups-state.json"],
  "pickups": true
}
```

If Shepherd's `create.json` requires a model, replace `"pickups": true` with `"pickups": { "model": "<model id>" }` on the runner. See [Shepherd's README](https://github.com/ourostack/shepherd/blob/main/README.md#wakes).

After setup, check `shepherd wakes status` on each observer. Look for a recent run of `pickups` and a `last ok poll` for the repository since setup, with no error or hold. If it says `not run yet`, check the watch and `enabled`. Don't use `shepherd wakes poll` to inspect it: even with delivery disabled, that runs the poll.

Shepherd [saves and rechecks](#save-a-pickup-before-dispatch) each pickup the observer wins before sending Desk's message and markers to a new worker. Even a poll with no new pickups can start a worker for a saved pickup. With no new or outstanding pickups, Shepherd starts none.

Before moving another drain, follow one issue in `shepherd wakes status`. Check for delivery to one session. **`delivered` is not a claim.** After a poll reads the worker's marked claim, run `node <drains>/run.mjs status` on the winning observer with the same `--config` and `--state`. Look for `claimed` and the matching `commentId` in Desk's `pickupState`, not just the pickup disappearing from Shepherd's open list.

### Take a change or recover a lost reply

For manual pickup, run these commands with the same `--config` and `--state` paths on the same observer. Don't run a second poll alongside Shepherd:

```sh
node <desk>/plugins/desk/mcp/scripts/drains.js poll
node <desk>/plugins/desk/mcp/scripts/drains.js status
node <desk>/plugins/desk/mcp/scripts/drains.js poll --resume example/widgets#7
```

1. The first shared poll records each open issue’s identity, update time, comment count and fingerprints of its title, body, labels and assignees. Desk checks membership again in case issues moved between pages. If time or GitHub’s quota limits the initial checks, `status` shows how many are verified and how many remain. The next observer continues from that first listing. Nobody gets a pickup until every original issue has a verified baseline. Desk then offers intervening edits, replies and new issues, including changes that happened before it could read the full history.
2. On a change, one observer gets a `pickups` entry. Follow its `message` in the [issue drain](../skills/draining-issues/SKILL.md) you are already running. Read the issue, check ownership and recheck the request before acting. A quiet poll needs no worker turn.
3. Put `claimMarker` or `answerMarker` on a new line at the end of your visible claim or answer, using the configured account on that issue. Both include the normal drain status marker. Desk never posts a comment.
4. Check `pickupState` in `poll` or `status`. Only a poll that reads back that change's marked comment can move `unconfirmed` to `claimed` or `answered` and report the comment ID. Delivery, `ack` and time passing cannot do that. A marked status refresh stays quiet. Each new pickup has its own markers, even for another reply in the same second. A reopen counts even when the maintainer removes a `drain:` label alongside it.
5. **Use manual `--resume` only after checking the issue and confirming nobody is already working on it.** If Git accepted an admission but its reply went missing, the next poll can return the pickup only on the observer that saved that attempt. If the poll's output was lost, the original observer's `pickupState` lists the `resume` arguments. Run them to recover the same offer in `resumed`. Without `--pickup-receipts`, ordinary polls never resend it. A held poll or a failed verification cannot grant recovery. Check `resumeNote`, `status` and `errors` before trying again. This is still a normal poll: handle any other new `pickups` and `wakes` as usual.

Keep the observer's state, the verified heads beside it (`<state>.pickup-heads.json`) and its clone's `refs/desk-journal-seen/` ref. Repository names share one lowercase identity. A replacement clone must agree with the observer's last verified head. Desk refuses missing history, rollbacks and merges in a pickup journal. Restore the verified linear history at the original origin before polling again. Never initialize a replacement to clear an error.

A quiet poll (HTTP 304) costs one GitHub request with a cached login. For listed issues, shared pickup checks the edit history against the issue's actual content and reads the comments, events and timeline. It verifies changes again before accepting them. A [review coming due](#review-a-wait) also requires this check, even when the issue is absent from the change list. The journal stores identifiers, fingerprints and review times, not titles, bodies or comment text. Two reopens in the same second have different event IDs. If a comment changes from A to B and back to A, both edits count when a poll sees B in between.

GitHub can add a mention to an issue's timeline without changing its `updated_at`. Shared pickup records earlier mentions during the first inventory and notices new ones the next time it reads that timeline. You don't need to edit the issue to finish setup.

When a bot edits its own report, shared pickup compares it with the previous version of that comment. A new run number or duration stays quiet. A change from passing to failing, or back again, counts. Human edits still count even when only a number changes.

### Save a pickup before dispatch

**Leave existing named-session polls unchanged.** Do not mix named wakes and shared pickups until the runner accepts `--pickup-receipts` on ordinary polls, still reserves each named wake and can recover an interrupted delivery. Never use the targeted `--pickup-receipts --resume` check as a delivery poll.

Upgrade the runner first. Refresh `run.mjs` with the updated Desk’s `drains.js status` and keep the same observer, state home, config and state paths. `pickup-held` means the launcher could not verify that the selected release understands pickup receipts. Restore the updated release before retrying. Offers already printed without receipts stay manual: Desk cannot tell whether a worker started.

1. Run `node <drains>/run.mjs poll --pickup-receipts` on each observer. A lost reply costs no work: the winner repeats each still-open, verified pickup with the same `pickupId`, message, markers and `ack` until the runner reports its save. A new change gets a different ID even within the same second. Named wakes still use `done`.
2. Durably save the entire pickup and one operation keyed by its `pickupId`. Reuse that operation on a repeat or manual recovery. Verify `ack` names the trusted Node executable and this observer’s stable `run.mjs`, repository, ID and absolute config and state paths. Execute those arguments directly, without a shell or `--error`. If the reply is lost, retry the identical command.
3. Accept only `{"ok":true,"changed":true,"reason":"saved"}` or `{"ok":true,"changed":false,"reason":"already_saved"}`. `stale_or_wrong_observer` refuses an obsolete or foreign receipt. `unverified`, a failed command or any other reply means keep the operation and check again. Exit status alone gives no permission to dispatch.
4. Immediately before first dispatch or recovery, including after a restart, run `node <drains>/run.mjs poll --pickup-receipts --resume example/widgets#7` with the original paths. The winner’s `pickupState` shows these arguments, including `--config` and `--state`, in `resume`. This checks only that issue, the account, config, journal and local owner.

**Require both the successful save reply in step 3 and a fresh, exact match in step 4.** Even a pending offer can match `resumed`. Proceed only if `resumed` matches the entire saved pickup, the matching repository and issue in `pickupState` report `runnerSave: "saved"`, and `errors` is empty. A missing result, hold or error grants no dispatch. Keep the saved operation and follow the reason in `errors`:

| Code | What happened | What to do |
| --- | --- | --- |
| `drains_pickup_moved` | This pickup or the drain settings changed while the check ran. | Check it again. |
| `drains_pickup_obsolete` | The issue closed or changed, or a newer change or a claim replaced this pickup. | Don't dispatch it. An ordinary receipt poll offers any new work, including after a reopen. |
| `drains_pickup_not_saved` | This observer has no saved pickup for that issue. | Dispatch only what an ordinary receipt poll offers. |
| `drains_pickup_changed` | The drain settings are missing or differ from the ones the pickup was saved under. | Restore the original config, state path, account, filters and `pickupJournal`, then check again. Do this before an ordinary poll, which drops the saved pickups of a drain missing from the config. |

Polls and updates to other issues during the check don't affect it. `pickupState` keeps listing a saved pickup as `unconfirmed` after its issue closes, without `resume` arguments.

On the winner, `pickupState` shows `runnerSave: "pending"` or `"saved"` while the issue is `unconfirmed`. Other observers may not know the save state. Only an ordinary poll that reads back the marked comment can confirm the claim or answer. Receipt polls verify the account afresh and recheck open issues while a save is pending.

An overlapping poll on the same observer leaves a pending journal write alone. A push can still reach Git after the writer stops. Before replacing an uncertain draft with a different change against the same parent, Desk advances the Git head without changing the record. If the delayed push wins instead, Desk keeps its draft for recovery. Quiet polls and retries of the same change need no such commit.

### When setup stops

Desk saves the first listing in the shared journal before checking membership again. It uses GitHub’s server dates before and through that listing to tell old activity from new work. An older issue missing from that listing is not a new arrival. A verified reopen after the listing counts even if setup paused for quota. `drains_seed_time_unknown` means a date was missing, stale or out of order. Retry when GitHub returns consistent dates. This extra listing and date check only run during setup.

`drains_seed_history_unknown` means Desk cannot separate earlier activity from a change during setup. Desk keeps the first listing and retries incomplete reads. If a complete read still leaves the history uncertain, Desk saves the verified snapshot under `seedRemaining[number].held`. For example, a reader may have edited a comment in the second it was listed, a bot may have replaced its report before Desk read the original, or someone may have deleted a reply. A later status update, a different observer and time passing cannot clear that hold.

Only the trusted journal operator can reconcile a held snapshot. Stop all observers. Verify the pinned origin and latest linear history, then use the existing work journal’s `read()` to get `before`. Check the original issue, edit and comment history against the first listing and the exact held revision. Account for any work through that revision on the issue. If you cannot verify the boundary or the work, leave it held. Never substitute the latest revision or reset the queue.

Once verified, copy `before` to `after`, move **only** that issue’s `held` snapshot into `after.seen[number]` and remove its entry from `after.seedRemaining`. Keep `seeded: false` and the remaining map, even if empty. Require `await journal.swap(before, after)` to return `true` and read back the same record before restarting observers. If the head changed, stop and recheck. The next poll checks membership again and compares later changes with the reconciled snapshot.

If an issue's reads disagree or its edit history no longer overlaps the previous check, Desk keeps the previous evidence and any pending attempt. Check the reported issue and retry the poll when its history is available. An unseen change that disappears between polls cannot be recovered from identical snapshots. If the repository's snapshot exceeds the journal's 1 MiB limit, `drains_pickup_journal_full` stops publication. Keep the existing journal and reconcile outstanding pickups before switching delivery.

## Which issues still need attention?

Add `"causeOfferSeconds": 900` to one drain to track open issues and flag those still open 15 minutes after Desk first offered them in a wake. Choose a whole number of seconds from 1 to 2147483647. Omit the field to turn tracking off. Tracking uses the existing polls and never schedules a wake.

`poll` and `status` return `causeState` keyed by repository. Use `freshness` to judge the read: `lastOkAt` can advance even when Desk defers issues. `lastCompleteAt` advances only on a full read with no deferrals. Use `poll.causeState[wake.repo]` for the full list. A wake carries `lastCompleteAt` and its own `freshness`. A waiting event can be stale even after a fresh inventory if its issue closed or changed. Check the current issue before acting. Acknowledge delivery as usual.

- `fresh`: Desk read the full inventory. `partial`: it checked changes only, including a 304. `stale`: an issue was deferred, a poll failed or was held, or the last full read is at least an hour old. `unknown`: Desk has no verified inventory yet or cannot read the tracking file.
- `sources.inventory` and `sources.changes` each report `coverage` (`complete` or `unknown`) and `ageSeconds` since the last successful check of that source (`null` if unknown). `deferred` lists every issue number still awaiting a decision. A delta can settle an issue it lists. A 304 or a hold cannot settle one.
- `sources["issue:12"]` reports issue 12's `observedAgeSeconds` since Desk first saw it and `ageSeconds` since its last successful check, or since that first sighting if no check has succeeded. Repeated deferrals leave both clocks running. Coverage stays `unknown` until the inventory is seeded. After that, one issue can have a complete check while another is still deferred.
- `causes` starts with the first complete inventory, which can take up to the next hourly sync if you enable tracking between polls. Desk keeps earlier observations and offers provisional until that read confirms the issue is open. Each open issue has a `number`, `updatedAt`, `firstObservedAt`, `firstOfferDeadline` (`null` until offered) and `overdue`. The list includes issues beyond the 20 titles in a wake. Every cycle checks deadlines, even when it skips GitHub. A retry or a delivery receipt cannot reset one. An explicit close or absence from a complete inventory retires the cause. Reopening requires a revision newer than the close or the check that found the issue absent. An older wake cannot start a deadline for the reopened issue.

Desk saves these records separately in `state.json.causes.json` (with `--state`, append `.causes.json` to that path). A poll identifier in ordinary state puts overlapping reads in order. Only the winning read updates the inventory. Any runner that offers a wake can supply the first offer. Desk uses the earliest offer in the first poll that offered the issue, with the delay configured then. This includes a waiting wake first offered on a hold or a 304 after tracking starts. The offer alone cannot confirm that the issue is still open.

If a result arrives out of order, Desk keeps the last confirmed inventory and waits for the missing read. Coverage is unknown. `firstOfferDeadline` and `overdue` are both `null` when Desk cannot verify a deadline. Desk keeps up to four outstanding polls. If a missing read falls outside that window, a later full list cannot tell which issues closed and reopened during the gap. Desk marks those deadlines unknown until the affected issues close. A confirmed close after the gap gives a reopened issue its own deadline, even while other issues remain uncertain. After four polls, Desk combines old closure times into one cutoff. An unfamiliar issue with an older or equal revision needs a newer revision before Desk can confirm it.

When tracking is on and GitHub limits how many edit-history pages Desk can read, a new scan joins behind waiting scans. An issue edited on every poll cannot keep taking the only available page. A failed read counts as a turn.

Polling with tracking disabled leaves the tracking file in place. Re-enabling tracking, re-adding a removed drain or changing the configured account or session starts a new inventory. If the saved list fails its consistency check or the file version is unsupported, Desk reports unknown coverage, leaves the file untouched and continues delivering ordinary wakes.

## What wakes a drain

### Carry on before taking new work

For a named session, set `account` to its GitHub login and `claimAs` to the exact name it uses with `gh ouro-pr claim --as`. A login alone cannot distinguish two drains. For example:

```json
{ "repo": "example/widgets", "session": "widgets-session", "account": "maintainer", "claimAs": "widget-drain" }
```

Claim each issue as you start its worker, with `gh ouro-pr claim <issue link> --as widget-drain`, and never with a comment you write yourself. The command assigns the issue, so nobody takes it for free. When two agents claim together it keeps the first and tells the other. A claim or release counts only from the drain's own account or from an owner, member or collaborator of the repository, because anybody can comment on a public issue. If a claim already says `Ready for review: <commit link>`, it gives you that commit and says whether it's held or already merged. If neither, open the pull request from it instead of building the fix again. Keep your notes on the comment it posts: leave its first line as it is, write above its hidden marker, and end with `<!-- ouro-drain-status -->` on a line of its own. `gh ouro-pr release` ends the claim and unassigns the issue, so others can find it. **A claim says somebody is on the issue now,** so claim again only as a worker starts or while one is still working. A wake on its own is no reason to. None of these comments and assignment changes wake the drain that made them. When an issue has several claims, Desk goes by the same rules as the command: the first one stands until it's released, taken over, or replaced by a claim made over two hours later. After a release, only a new claim takes the issue back: editing the old claim comment is a note.

The next full poll checks all open issues. A wake puts your claims first, with the quiet time and a link to the work or comment. Desk reads the named claim itself when it carries the status marker. Only older claims without that marker use a separate progress report from the same account. For compatibility an unnamed marked report can still be selected there, even if it is another worker's answer; check its author and context before acting, and add the status marker to the named claim to remove that ambiguity. `events` carries `carryOn` for these issues. An ordinary reply on the same issue keeps its reason. Neither the title limit nor the age of the claim limits this list. `ack` confirms delivery only. Until the claim changes, it can come back with later news. Two kinds come back less often, each at most a day after its last confirmed delivery:

- **Accepted, with no pull request:** first with the next wake after it is new or edited.
- **Blocked or waiting, with no valid `Look again by:` time:** first with the next wake a day after it is new or edited.

**When a claim's pull request merges and its issue is still open, the claim comes back by itself, once,** marked `merged, issue still open: finish what's left, or close it`. Merging changes nothing on an issue it leaves open, so every ten minutes Desk asks GitHub about the pull requests the claim names and the ones linked to its issue. After that the claim comes with other news at most once a day. It stays out while any of them is open or can't be read, or if it names some and none of them, named or linked, has merged. A linked one that merged before you took the claim doesn't count. If the claim says it's blocked or waiting, it keeps to its wait. `status` lists the claims whose pull request has merged, and says when Desk couldn't check.

1. Before acting, even if you won't claim, recheck the issue and pull request comments, claims, assignees, what each open pull request fixes and the [saved checkpoint and writer](../skills/session-resumption/SKILL.md#checkpoint-before-handoff). Someone can take responsibility for the fix in a comment before the diff includes it. Reporting a finding or having time to help doesn't do that. An older claim can have a separate status comment and no handoff line. Follow its evidence. Neither an idle worker nor a missing pull request proves the work finished or explains why it stopped. Then check that somebody is on it now:
   - **A model provider refused a request on content grounds:** this comes first. Start no worker on the refused work and offer it to nobody. [Keep the refusal off the issue and keep the claim until someone has taken over](../skills/draining-issues/SKILL.md#keep-unfinished-promises-visible). On the issue, say only what is done, what else is left, and which part isn't being worked on and isn't free to take. Privately ask the agent that coordinates the work again. Never take a refusal to a person: if no agent coordinates the work, record it privately.
   - **A worker or reviewer is on it:** keep the claim and don't start another writer. Then renew it with `gh ouro-pr claim <issue link> --as widget-drain --renew`. In the claim's last hour, or once it has lapsed, that gives it a fresh two hours. Before then it posts nothing and says when it can: check on the worker again a minute after that time, and renew if it is still going. Never renew on a timer alone. If it refuses, read why: someone else has the issue, or it was released. If someone else has it, leave it to them. Run it without `--renew` only if nobody has the issue and the work should go on. Editing the claim doesn't renew it.
   - **Nobody is on it:** start a worker or reviewer for the step that is left, and claim again without `--renew` as it starts, because a quiet claim may have lapsed. Otherwise hand it on. This covers a saved fix waiting for review and an accepted one that still needs its pull request.
   - **A person put it on hold or asked to wait, or a rule stops everyone:** push any work, [note the hold and its `Look again by:` time on the issue, then release your claim](../skills/draining-issues/SKILL.md#when-you-decline-or-stop-partway). Offer the held work to nobody. Desk still brings the issue back then.
   - **Only another machine can do what is left:** [ask on the issue for a worker that can](../skills/draining-issues/SKILL.md#when-the-work-needs-a-different-machine), and hand it on as below.
   - **It waits for something you follow up yourself,** such as an answer you asked for: keep the claim and its `Blocked:` or `Waiting for` line, as below.
2. If a newer claim on the issue is under another drain's or agent's name, link your saved work there for its owner, then release yours. Several agents can share one GitHub login, so go by the names in the claims. Otherwise keep the same task, and its writer if it has one. Review the saved change.
   - **If it already has an open pull request,** write `Pull request: <URL>` on its own line in the claim, and don't open another.
   - **Once a review accepts the whole current change with nothing left to fix,** the drain or its worker opens the pull request through the repository's usual process, without waiting for anyone else to. If the claim says it belongs in another pull request, take it there. Publish only a clean copy without private history. If an evaluation is outstanding, look for its run or result first. If there is none and nothing on the issue says to wait, start it yourself the way the repository's docs say, or join the group that runs it. Those docs are enough, so don't wait for anyone to authorize it unless they name who must. If you can't run it, say why and ask someone who can. Say in the pull request where the evaluation stands, keep auto-merge off and don't merge before its result. `gh ouro-pr wait <number> "<what>, because <why>"` does both for a pull request opened with `gh ouro-pr`.
   - **If a running worker says your brief omits pushing or opening a pull request,** check the recorded authority. If it covers that step, correct your brief privately with that worker: cite the authority, its source and limits. Seek approval only for a step it doesn't cover, and name that step. Correcting the brief never overrides a hold, an explicit stop or a refusal from a tool, host or permission check.
   - **If it waits for something you follow up yourself,** write `Blocked: <reason, who can clear it and where you asked them>` or `Waiting for <the same>` on its own line in the claim. Start the line with those words, with no bullet or bold. Give the worker's own reason. On the next line put [`Look again by:` and a UTC time](#review-a-wait), and Desk brings the claim back then. Without a valid time it comes back with other news, at most once a day.
   - **Ask someone real.** Name a session, agent or person who can be reached and ask them where they will see it. An issue comment alone may reach nobody. A role or an approval with no name behind it, such as "the release owner", "the sandbox operator" or "needs approval", is nobody: find out who holds it. If nobody and no rule asks for the approval, it isn't a reason to wait. A refusal from a tool, sandbox or permission check still stands: don't work around it. Give its exact words and ask whoever can change it.
   - **To hand it on, or give it up,** push the work, write its commit link and the step that is left on the claim, then run `gh ouro-pr release <issue link> --as widget-drain`. If the change is ready, use the `Ready for review:` line, in place of any transfer line, because `gh ouro-pr claim` gives that commit to whoever claims next, even after a release. Write before you release: Desk stops bringing the issue back to you then, and the next agent has only what the issue says. Nobody else can fetch a `coordinator verified transfer`, so don't release that claim until its commit is pushed. A label or a status refresh alone does not advance the work.
3. If the only copy of the work is with its worker, save it before anything else. Before a worker goes idle, verify a durable copy outside its disposable checkout. If allowed, read back the remote branch and match its commit and tree. Otherwise have the coordinator save the transfer in approved storage, read it back and acknowledge the matching SHA-256. If neither works, report what prevented preservation and who can fix it. Keep private material, session IDs and paths off the issue.

For a verified handoff, end the existing claim comment with these three lines, substituting the actual commit URL and drain name:

```text
Ready for review: https://github.com/example/widgets/commit/0123456789abcdef0123456789abcdef01234567
<!-- ouro-claim: widget-drain -->
<!-- ouro-drain-status -->
```

For a transfer use `Ready for review: coordinator verified transfer <64 lowercase hex digits>` instead, only if the digest can be shared. Otherwise keep the evidence private and use the ordinary claim. Desk checks that the named commit exists in the same repository. For a transfer it relies on the coordinator's acknowledgement; it cannot inspect the private copy. Remove the ready line when the handoff is settled. Record a blocker, `Review accepted at …`, or the pull request on the claim as appropriate. `Review accepted` alone doesn't stop Desk offering the claim. An open pull request that closes the issue does, and so does a line on the claim that starts with `Pull request: <URL>`, until that pull request merges. `Blocked:` or `Waiting for` makes it wait: until its `Look again by:` time, or for a day if it has none. A pull request that only says `Relates to` doesn't, so record that one on the claim.

An explicit handoff wakes the owner once per checkpoint. Other status edits stay quiet. Before offering work, Desk checks the GitHub viewer, open issue revision and linked closing pull requests. Record the fix as `Pull request: <URL>` on the claim. A link to a dependency in the discussion does not count as the fix.

On a wake or retry, Desk rechecks claims and pending assignments missing from the change list, even on a 304. A failed read holds just that item. If the reason for the wake disappears, accompanying claims alone do not wake the drain. A live wait keeps its own review-only wake. Shared pickup uses the journal instead of `claimAs`: a status update cannot assign a peer's work. Each subsequent change points to the last confirmed claimant until the issue records a new claim or answer.

An independent backlog check must reconcile its own full list of claims and durable worker records before assigning new work. Desk does not change that check's paging, worker dispatch or permissions.

### Correct a mistaken stop

Instead of `Blocked: Metadata concern.`, write `Blocked: The widget drain paused review until it verifies that the build tool adds the attribution line.` Reuse that wording wherever the same check applies and is safe to mention. Keep sensitive details and the links between issues in the drain's private records.

Once the drain verifies the line, [correct all its affected notes now](../skills/draining-issues/SKILL.md#when-you-withdraw-a-reason-for-stopping), including older notes the records tie to that check. Edit the original `Blocked:` or `Waiting for` line: appending a correction leaves the claim stopped. Remove the matching `Look again by:` line, not another wait with the same time. If licensing still blocks one review, keep its claim, blocker and reminder.

Before starting a review, read back the latest saved revision of the corrected note. Check that the stop is gone and the current writer's claim remains visible. A read after review starts is too late. Keep the claim through follow-up. Even `Claim released: no` at the start of a line hides the review from the next wake.

If only publication is on hold and the current reviewer may continue locally, name what is held instead of marking the whole issue `Blocked:` or `Waiting for`. Keep the reason, time and any `Hold:` line. On your own claim, put the local review line directly above the reminder:

```text
The operator paused publication until licensing clears. Finch will check.
Local review only. Do not publish.
Look again by: 2026-11-13T17:00Z
Hold: h7:publish
<!-- ouro-claim: widget-drain -->
<!-- ouro-drain-status -->
```

The next wake lists that review separately. Another reminder, even in the issue body or a different comment, keeps the claim quiet without lifting the restriction. Keep a real `Blocked:` line even after the reviewer finishes. With either restriction line, a blocked claim without a valid time returns with other news after a day, for a check only. A future time keeps it quiet until then. The publication restriction applies to new comments too, even before the reminder is due and even when an open pull request or a release takes the claim out of the wake. The reminder does not restore ownership.

**Keep the restriction in the current note.** A review can start and finish between polls. If review finishes first, replace `Local review only. Do not publish.` with `Do not publish.` on its own line. Keep the reason, reminder and any `Hold:` key. Renew the time in place. If the hold ends first, remove only its time and `Hold:` line and keep the local-only line through follow-up. Remove the restriction only when both have ended. Do not copy it onto an unrelated wait. Neither a deadline nor a hold ending authorizes publication.

Older reminders may describe the hold without a restriction line. A question like “Publication hold lifted?” still calls for a private check. A clear statement that the hold ended can supersede the earlier wording of that reminder, not a restriction line, a `Hold: h7:publish` key or a separate wait. A `:publish` key directly below a valid reminder restricts the wake in either the issue body or a comment by the polling account. It does not identify a reviewer or establish ownership. Check the current instructions before acting, even if the wake lists the reminder with ordinary work.

After a lapse, recheck the owner and reviewer. Keep an active review, an independent hold and any work whose only copy is with you or the reviewer. If nobody continues ready work and no hold remains, verify that an authorized successor can retrieve the saved copy. Record what remains, then release only your own claim. This does not authorize a push or a pull request.

If an edit times out or a record is unreadable, keep the correction and its next check in the private task record. A private date or a comment saying "pending" won't wake a quiet drain. Where permitted, use the [existing issue review](#review-a-wait) on a related, watched open issue you have confirmed is unclaimed. If you just released that issue, read back the release first. Save the reminder separately under the polling account, then read back that revision and its text. Keep the released work available for pickup. For example, if issue 19 is public:

```text
Look again by: 2026-11-13T06:02Z
Finch will retry reading the earlier stop on issue 19. This issue is free for pickup.
```

If no eligible issue is available or the write is refused, keep the unsent reminder and reason private. If delivery is uncertain, record it as unconfirmed. Neither counts as scheduled. On the next drain turn or backlog review, reread the note even if the wake names a different issue. If the correction already landed, remove its reminder without repeating the edit. Otherwise retry only what is still needed and permitted, preserving every independent wait. Recheck claims before renewing a reminder.

This is not a [hold ending](#review-a-wait). Don't change `endedHolds`. `drains why --hold` can locate tagged waits from the last poll, but it can't find untagged notes, prove who set a stop or tell you what you may do.

### Review a wait

Put `Look again by: 2026-12-26T22:00Z` on its own line in the issue body or a comment by the polling account. Use your own UTC date and minute. On the next line say what ends the wait and who will check. The first successful poll at or after that time reports `#12 Title (look-again time passed)` even if nobody touched the issue. The wake names every issue due for review, including those beyond the first 20 titles.

**To hear when a hold ends sooner**, put its public alias and the part you need directly below the time. Give each independently restricted action or machine its own pair, even if the times match:

```text
Look again by: 2026-12-27T17:00Z
Hold: h7:build
Look again by: 2026-12-27T17:00Z
Hold: h7:delete-a
```

Choose a fresh alias for each hold. Both names start with a lowercase letter and take up to 40 lowercase letters, digits or hyphens each. Keep what an alias stands for private if it's sensitive. The note beside it still says who asked for the hold, or that their name is withheld and who can confirm it. `drains why --hold h7` lists each matching issue, key, UTC time and whether Desk has offered the early review, across the last poll's inventory. An offer is not a receipt. The command reads the repository list and state without polling. Use the same `--config` and `--state` as `drains poll`. If any configured repository is missing or incomplete, the lookup exits 1. Let the poll finish before treating an empty list as evidence. Desk cannot infer holds from prose.

When you confirm that building can resume, add `"endedHolds": ["h7:build"]` alongside `"drains"` in the runner's private `config.json`. Keep prior entries and add each part as it ends. Use the same keys on shared observers. A missing entry, a change in wording or a public comment cannot end a hold. The next successful poll offers each matching issue once for that part, even on an unchanged listing. One event groups parts that ended together in `endedHolds`. A failed send keeps its receipt for retry. The review asks the owner to check current instructions, remove only the pair that ended and keep every other wait. It does not authorize work or change the issue. Until removed, each UTC time still has its usual review below.

**The time is a reminder, not an answer.** If what the issue waited for has happened, or the wait names no issue, event or person ([an agent can't stop other agents' work](../skills/preflight-actions/SKILL.md#told-to-stop-or-about-to-tell-others-to)), link what shows it if public, remove the time and its matching `Hold:` line if present, and carry on. Otherwise write what you found in your own comment and edit that time in place, even in a note another agent wrote. Desk looks for these times only in the issue body and in comments by the polling account. Any agent using that account can edit those comments, so you don't need to ask the author. Change only the line for the wait you reviewed, and leave the rest of the note and every other wait as they are. A later comment leaves every older line active. Quotes and code blocks do not count.

**A wait covers only what can't start yet.** Before you set a new time under your own claim, ask whether everything that is left really has to wait. If no worker is on it and part of it could start now, here or on another machine, without breaking anybody's stop, start a worker, claim again as it starts, and give the other parts' waits their new time. If you have no machine for one, or won't start one now, hand the issue on. Push only if authorized and verify that a successor can retrieve the work. Write on your claim its commit URL (on its own `Ready for review:` line if it is finished), what can start now, and what has to wait and what ends that wait. Ask whoever takes it to put a time back for that part. Then remove the passed times and the `waiting` label, and run `gh ouro-pr release`. If all of it waits for something you follow up yourself, such as an answer you asked for, keep the claim and offer the work to nobody: ask again if the answer is late, and set the new time. If all of it waits because a person put it on hold or a rule stops everyone, set the new time, push only if authorized, verify that a successor can retrieve the work and release your claim too, but offer the work to nobody. Work a model provider refused on content grounds follows [its own row](../skills/draining-issues/SKILL.md#keep-unfinished-promises-visible). Never release while the only copy of the work is with you or its worker, and leave a claim under another name to its owner. A new time on a claim nobody is working under keeps everyone else away from work they could do.

`ack` confirms delivery. If the same time remains on the open issue 90 minutes after delivery, the next successful poll offers it again. Each delivery starts a new 90-minute turn for just the times it included. A failed send keeps live reminders pending even if the review finishes, the claim is released or a pull request takes over. A retry drops withdrawn times and hold keys. Multiple times due together share an event (`lookAgain` lists them). Ordinary issue changes can still wake the drain independently.

`status` lists unanswered hold reviews by issue number and time, even when no wake is waiting for delivery. It also names issues with an invalid or empty time, or with a `waiting`, `blocked` or `on-hold` label and no time.

The first inventory after upgrade reads existing waits, including older comments. Desk checks comments on refreshed listings because a same-second edit can leave both the issue time and comment count unchanged. When the GitHub CLI's credential changes, Desk verifies the account again rather than waiting for the daily login check. A different account gets a fresh inventory.

A named drain without `claimAs` can normally report a review straight from an unchanged listing (HTTP 304) without more GitHub calls. After an interrupted inventory, named drains with or without `claimAs` recheck due and undelivered reviews in small batches, even on a 304. New arrivals need not wait for the last batch. A failed read holds the retry until Desk can check the issue again.

Shared pickup verifies the due issue before offering the review to one observer. If ordinary work and a review overlap, one pickup carries both. Removing a time replaces the old pickup with just the outstanding work, or withdraws it when nothing remains.

A later deadline, hold ending or issue change can carry an unanswered deadline forward. It does not repeat a manually offered or saved hold ending. Until the runner saves a hold pickup, the winning observer retries its original receipt on an unchanged issue. If news arrives or one wait disappears, the replacement carries the remaining parts still awaiting a manual offer or a runner save.

The journal can accept a pickup before the winner gets the reply. A peer cannot tell whether the winner offered it manually or saved it. While the hold pickup is unconfirmed and a part remains, the peer leaves changes to that issue for the winning observer. Run `drains poll` there. A marked claim or answer lets peers verify the outcome. Other issues continue independently.

While a pickup is unconfirmed, only its winning observer can renew the review. Its 90 minutes start when the runner saves the pickup, or when Desk prints it for manual pickup. Until the runner saves, the same offer keeps its ID. A marked claim or answer settles that pickup. If the time remains, any observer can offer a fresh review 90 minutes after the marked comment, with the usual ownership checks.

If an older journal did not record when the pickup was confirmed, Desk checks the original marked comment. If it can no longer verify that comment, it waits one turn from the first complete read of the issue. Later polls do not restart that wait.

### Other issue changes

An issue is news when something other than the drain changed it since the revision last recorded: a new issue, a title or body edit, a comment, a reopen, an assignment change, or a label change. These are not news:

- a new issue the drain filed or already triaged: a label in its `drain:` namespace, or the `<!-- ouro-drain-status -->` marker in its body, is there before the poll first sees it, so the issue is recorded as seen and only later changes by others count;
- the drain's own status comment and its edits. For a drain with `claimAs`, the polling account's comment must contain `<!-- ouro-drain-status -->` and either `<!-- ouro-drain-status: <claimAs> -->` or `<!-- ouro-claim: <claimAs> -->` on a line of its own. Replace `<claimAs>` with the exact configured name. In a separate status comment, put the named status marker on the line before the original marker. On a claim, use only the original marker, last, because the claim already names the drain and an extra line above it can hide a `Ready for review` handoff. A marked comment without the drain's name, including an answer from another worker on the same account, wakes the drain. Workers must answer in separate comments, not by editing the drain's status or claim, and must not use the drain's named marker. The name distinguishes cooperating workers, not an impersonator. Without `claimAs`, or before updating the watcher, the original marker and polling account still identify a status comment, so an answer the drain needs to read must leave out the marker. The polling account is whoever the drain's token is (`GET /user` on its own `account`'s token), resolved per repository;
- labels starting with `drain:`, any label in the drain's `ignoredLabels`, and any label whose name matches a regular expression in its `ignoreLabels` (case-insensitive, for example `["^waiting:", "^lane:"]`): the escape hatch for a lane's own labels;
- a label, reopen or assignment change made by the polling account during the drain's turn, whatever the label. The turn opens when a wake is delivered (a minute earlier, for a drain that acts before the delivery is acknowledged) and lasts 90 minutes; the poller keeps each drain's recent delivery times in its state (`turns`). The same account's changes outside a turn, and anyone else's inside one, still wake the drain;
- a body edit that only bots made, whoever created the issue. When its body changed (its title did not) the poll reads the issue's edit history over GraphQL (`Issue.userContentEdits`, 100 a page, from the start and the end in turn once a baseline is recorded) and stays quiet only when it has at least one edit since the revision last recorded and every such edit is a bot's (`Bot` or a login ending `[bot]`), so a health table a bot refreshes every few minutes wakes nobody. A person's edit anywhere in that interval wakes the drain, whatever bots edited around it. So does anything the history cannot prove: an edit whose editor is unknown or gone, a deleted edit, an edit with no id or time, a history that cycles or stands still, a changed title, or a revision recorded before the poll kept titles. The issue's creator is no part of the decision. A person's edit that wakes the drain also leaves the baseline, so the next body change is read from the end of the history instead of starting over, but only when every edit is accounted for (the poll read its whole side of the history, or found exactly the new edits the count says exist); when it stopped at that edit with edits unread, as in a newest-first history, no baseline is left and the next change is read from the start again, so an unread person's edit is never hidden under the count. GitHub caps `Issue.userContentEdits` at a rolling window of the newest 100 edits (`totalCount` stays 100 as older edits roll off): once a complete pass reads all 100 nodes and still sees every edit from the previous baseline's `tail` (proving nothing newer rolled off), bot edits stay quiet and person edits update the baseline without waking on every other refresh; if the baseline's `tail` has rolled off, the drain wakes conservatively, and a lagging read on a rolling window restarts fresh on the next poll instead of trusting the unchanged count. Comments, labels, reopens, cross-references and someone else's assigning or unassigning are checked as usual after a quiet body edit.
  The read is kept in the poll state per issue (`scans`), so it survives quota windows and a history of any length: each poll spends pages only while the account's GraphQL quota (the last `rateLimit` answer, each page costing what GitHub charged for it) stays above the 25-call reserve, pending reads take turns a page at a time (least recently served first) so none starves, and nothing else waits for them: an issue that needs no read is judged in the first poll. A read that stops (quota, network, authentication, a history that lags the issue) leaves that issue's marker where it was and the poll reports `N issue(s) were left for it` as its last error, with the code of the failure; that alone wakes nobody, and the next poll goes on from the saved page. Edits made while a read is under way are not a reason to restart it; an edit by a person among them still wakes the drain. Limits: GitHub's GraphQL answers, an append-only history and agreeing clocks are assumed, not verified; after a wake that read the whole history the next bot-only body change is read from its end, and after one that stopped early it is read from the start again.
- body lines that start with a key in `ignoredBodyTrailers` (`Active-at: …`), so a lane's scheduled beat does not wake the drain;
- comments that fit an `ignoreComments` rule: written by its `author` (case-insensitive) and, when the rule has a `match`, a body that matches the regular expression. A rule without `match` skips every comment by that author; the same bot's other comments still wake the drain;
- a bot's comment that repeats that bot's previous comment on the issue: the two texts are the same once run URLs and IDs, dates, times and durations (`took 14 min`) are replaced, so a daily "checks failed" report or a CI-budget note wakes the drain the first time and when its text changes, not on every repeat. A person's comment, a bot's first comment and a changed text still wake it;
- for named sessions, a reopen that is the drain claiming the issue: the polling account reopens it within a minute of its own `drain:` label change;
- commit references (`referenced` events) and edits to the drain's own marked comment, which the rules above already skip;
- closes, and cross-references: a cross-reference the drain made itself. When an issue's `updated_at` moved and nothing above was news, the poll reads its timeline, and a `cross-referenced` event after the last marker wakes the drain unless its source is the drain's own work: an issue or pull request the drain filed (a label in its `drain:` namespace, or the `<!-- ouro-drain-status -->` marker in its body), a pull request on a `drain-…` or `drain/…` branch, the drain's marked status comment on this issue that names the source (`#50`, `owner/name#50` or a link), or its marked comment on the source that names this issue around then. Put the marker in the body of every pull request the drain opens: it is the one deterministic link between a drain's pull request and the issue it fixes, on any branch name. Any other cross-reference is news, and its event says where it came from. A pull request's merge or close is not news: the drain learns a fix landed from its own PR. A closed issue is not polled at all. GitHub does not move an issue's `updated_at` for a cross-reference or a commit reference, so an outside cross-reference is noticed with the issue's next change, which can be hours later; the poll does not read every open issue's timeline to find it sooner.

## Spending little quota

A poll is cheap on the account's REST quota. Between full syncs it asks GitHub only for what changed: `state=all&sort=updated&since=` the newest change it knew (less two minutes; an empty repository seeds the cursor with the sync time), sent with the `ETag` of the last answer as `If-None-Match`, so an unchanged repository costs one call that GitHub answers with a 304 and does not count against the rate limit. A change that closed an issue is in that list and marks it gone; a reopen is news. Once an hour the whole open list is read again (a full sync), which also catches anything the `since` window missed. The changed issues it has seen before are then read together in one GraphQL query a batch of 20 (each issue's comments ordered by `UPDATED_AT DESC`, so edits to old comments on issues with more than 100 comments are still covered, and its label, reopen, assignment and cross-reference events since a minute before its last recorded revision), following independent cursors for up to five pages per connection and isolating alias-scoped GraphQL errors so sibling issues and later batches still complete. That answers the comments, events and timeline reads below in their REST shapes; an issue whose connection overflows those pages, stalls, hits an alias error, or cannot be answered when a batch fails or the GraphQL quota is short falls back to REST as follows (on teams-microsoft/tandem's drain those three REST reads an issue were about 240 of the work login's 5,000 calls an hour, 2026-12-07). The timeline of an issue is read only when its `updated_at` moved with nothing else news. Even then the history is read from its end: the events feed and the timeline are oldest-first and GitHub cannot filter them by time, so the poll reads the first page (which names the last), then pages from the last backwards, stopping at the first page that reaches back to the revision last recorded. Comment-history lookbacks (matching a bot's previous comment or finding the drain's marked status comment for cross-reference attribution) stop after at most the three newest pages, share their read across checks on the same issue, and match recently edited status comments directly from the poll's `since` comments, so a long issue with no match is never paged whole; the comments of a cross-reference's source are asked for since its time. What a poll spends follows what is new, not how long the issue's history is, and a failed read is judged again from the same bounded start on the next poll (its marker is not advanced). The account's login is asked of GitHub once a day and kept in the state. The edit history is read only for an issue whose body changed and whose title did not, with one GraphQL call per 100 edits, read to the end of the history however long it is (a cursor that repeats counts as incomplete). GraphQL has its own quota window: its reading is kept apart as `graphqlQuota` in the state and never replaces the REST quota that holds a drain.

Every answer's `x-ratelimit-*` headers are kept per account. When an account has 25 calls or fewer left, its drains are not polled until the window resets; when it is under 200 left (or under a tenth of its limit), they are polled at most every 15 minutes. Drains that share an account share the reading. `status` shows each account's quota first (`quota <account>: 4700/5000 calls left, resets <time> (read 2m ago); the last cycle used 3 calls, 2 of them not modified`) and `held: …` after a drain that is waiting on quota.

## Seeing a gap

`poll` saves each repository’s result before reading the next one. It allows up to 40 seconds per repository read, including a targeted `--pickup-receipts --resume` check. It reserves time for final shared pickup checks within the 90 seconds from launch, leaving time to return wakes before the runner’s two-minute limit.

If another edit history page or shared issue check looks unlikely to fit, Desk saves completed checks and leaves the rest for the next poll. A shared pickup still needs a fresh check of that issue before Desk can offer it.

If a repository times out, `errors` names it with `drains_poll_timeout`. Desk saves progress through the last complete page of an unfinished edit history and returns the other drains’ wakes. The next poll starts with the repository that has waited longest for an attempt. Failed attempts count. Repositories the poll skipped keep their place and contribute no calls to that poll’s quota totals.

After the first inventory, a named drain can finish an hourly listing or a look-again catch-up over several polls. Desk keeps completed issue checks and their pending news together. With `claimAs`, it saves quiet checks but leaves assignments and claims for a fresh ownership check. An unfinished issue keeps its previous marker. The next poll resumes at the unfinished page. Desk checks gaps in a multi-page listing before marking issues closed and leaves the next changed-issues read overlapping the start of the listing, so it can catch arrivals that moved to the front.

`status` shows how many open issues still lack look-again checks and how many reviews await verification. During a paused inventory, it also shows the next page and how many issues Desk has checked. After an hour without a successful poll, `stale` flags the gap alongside the last error, quota hold or lack of a recent attempt.

`status` (and the `status` lines `poll` prints) start with the Desk in use (`desk <version> (ourostack/desk@release 1a2b3c4d, the launcher's own copy)`; the JSON also has `desk.version` and `desk.release`) and then show, per drain, the last poll that read GitHub without an error and its lag (`last ok poll … (lag 2m)`), the last attempt, and how long the oldest waiting event has waited (`2 waiting (oldest 5h)`). A poll that keeps failing shows a growing lag and its last error; a read GitHub answers with a 5xx is asked once more at once, and if that fails too the last error says GitHub's server failed (`drains_github_server_error`, it usually clears on the next poll, nothing to do), while `Check gh auth status` is kept for a refused credential (HTTP 401 only) and any other refusal (403 permissions, 404, 422, an unreadable GraphQL answer) is reported as GitHub's answer without a credential diagnosis (`drains_github_refused`, `drains_graphql_failed`); a wake that is made but never delivered shows a growing wait. Each recorded event carries `seenAt`, the time the poll first saw it, and `why`, the one change that made it news (`new issue`, `title or body edited`, `comment <id> by <login>`, `labeled <name>`, `unlabeled <name>`, `assigned <login>`, `unassigned <login>`, `reopened`), so a wake nobody expected can be traced to a signal. The wake message names the reason after each issue (`#876 Title (cross-reference from owner/name#9)`), and each drain keeps its last 200 events in its state (with the Desk version, and the release commit for the launcher's own copy, that polled them), so `drains.js why owner/name#123` prints the reasons recorded for that issue (newest first), the marker the poll keeps for it and whether a wake is still waiting.

## Delivering a wake

`poll` prints one JSON value:

```json
{ "at": "…", "status": ["desk <version> (ourostack/desk@release 1a2b3c4d, the launcher's own copy)", "issue drain owner/name -> 58fbd57e: last ok poll 2026-11-13T23:43:29.106Z (lag 2m), polled just now, 7 open, 0 waiting, last wake 12m ago (1 issue)"],
  "errors": [{ "repo": "owner/name", "error": "GitHub answered HTTP 502" }],
  "wakes": [{ "id": "…", "repo": "owner/name", "session": "…", "message": "New or changed issues in owner/name: #12 Title. Drain them. Open the `draining-issues` skill and follow it before you answer. An issue or comment written by a bot can still be work. If this machine can't do it, say on the issue what it needs. \"No action\" in this chat reaches nobody.", "replaces": "New or changed issues in owner/name:", "events": [], "done": ["node", ".../drains.js", "ack", "--repo", "owner/name", "--wake", "…", "--session=…", "--config", "/…/config.json", "--state", "/…/state.json"] }] }
```

`replaces` is the prefix every wake for that repository starts with: a runner that can should take the session's older undelivered wakes with that prefix back before it sends the new one, since each wake carries the whole current state (Ouroboros does this through the app's session queue, so stale wakes never pile up). The runner sends each `message` to its `session`, then runs `done`; if the send failed it runs `done` with `--error <text>` added. If the runner stops before delivery, the saved events stay pending. The next poll of that repository retries them after any required checks of claims or waits. An acknowledgement for an older batch never clears a newer one. A failed read leaves the unfinished issue’s marker in place and shows in `errors` and `status`.

`done` carries the wake's session and the absolute paths of both files, even when `poll` used defaults. If the drain is missing or points to a different session, `ack` leaves the events pending. Restore the config and retry `done`, or repeat the original poll to wake the new session. To report a session refusal with an older `done` command that names only `--state`, add `--config <file>` with the config that poll used. A blank `--error` leaves both issue and alert receipts unchanged. Supply the failure reason or omit `--error` only when delivery is confirmed.

### Check a wake before sending it

Check who a wake is for and which batch it carries, not what it says. `done` must name the same repository, `id` and session. For an issue wake, `id` is the first 16 hex characters of the SHA-1 of `JSON.stringify([repo, events])`; an owner alert has an `alert-…` ID and no `events`. **Never rebuild `message` or compare its wording:** it changes between Desk versions, and a runner that did so refused real work. These checks don't show that the session is still the right one, so check that nobody has replaced it.

### When a batch stays unconfirmed

**Keep the original reservation. Do not replay the wake, run its `done` command yourself or change an issue to force a new batch.** Check `shepherd wakes status --json` and the destination session. Only the runner can match a late receipt to the original message and report delivery.

After Shepherd reports “already claimed” on two offers of the same batch to the same session, the next poll offering it also prints a separate wake for the owner. A poll can offer the batch even when `everySeconds` or the GitHub quota postpones the next read. Some old reservations produce no callback. If the same batch comes back without a reply after one drain turn (90 minutes), Desk reports the missing confirmation without assuming what happened. Neither case starts a successor.

The alert names the repository, every affected issue and the time since the first offer. It goes to `session` in `keepers.json` beside the drain config. If there is no distinct owner or the runner confirms the recipient refused the alert before delivery, set `"alertSession": "<owner session id>"` on the named drain to a different, reachable owner.

Desk reserves the alert before printing it. If the launcher records that it withheld the entire poll before printing anything, Desk can offer the unsent alert to the current owner. A missing or ambiguous receipt keeps the alert reserved across restarts and recipient changes. Check the original owner session in `status`. An alert receipt never counts as delivery of the issue wake.

Switching between a full session ID and a unique prefix of at least eight characters keeps the alert history. If several IDs in the drain config or that repository's alert history match, use the full ID. Delivery callbacks still need the exact session spelling from the offer.

If a legacy reservation cannot identify a message, check the issues and current claims with the existing drain owner. For each [review still due](#review-a-wait), the owner can record the finding and update or remove the wait on GitHub. The next read drops only the reviews that no longer apply. This settles the work without claiming the wake arrived. Ordinary changes still need the runner's delivery report.

### When a session cannot resume

If a drain's `session` is archived or gone, Desk passes the old session's verified model, reasoning effort and context tier to `shepherd create`. The first kickoff line is `Succeeds: <old id>`. Desk keeps the new ID in the drain's state and holds wakes until its first reply matches. Missing evidence or a fallback appears in `status`. Restore access to the usage records or point `session` in the config at a verified replacement. A start that failed or was cut off is carried on at the next poll under the same `--idempotency-key`, so Shepherd (0.22.24 or later) finishes the session it began and sends the kickoff once. An older Shepherd refuses the key: `status` says to update it, and wakes wait until then. After 30 minutes without success Desk uses a new key, since the app may have lost the first request; a session that still turns up from the old one is spare. Desk does not start another session while checking a reply.

A session the app will not resume, so each send is lost (`history_preserved`), counts as gone once its wakes fail that way 3 times in a row over at least 15 minutes with no delivery between; one such failure can pass, and `status` shows the count until then. Its waiting events go to the successor, whose first wake says the old session may already have seen them, since the app could not confirm delivery.

A session whose history is over Shepherd's resume cap (`history is over the 500 MB resume cap`) counts as gone on its first refused wake, since Shepherd never resumes it and the refusal is deterministic. The successor is a fresh session that starts from the drain's brief, never a copy of the oversize history. Shepherd refused the wake without sending it, so the successor's first wake warns only if earlier `history_preserved` failures left delivery unknown.

If the old session resumed but stopped before recording more usage, Desk keeps its last confirmation only when the settings before and after each resume match the root conversation's model, reasoning effort and context tier. A change, missing setting or conflict requires fresh root usage, even if a later resume switches back.

`gh auth token` is read up to three times, so a timeout or a busy keyring is retried; only gh's own "no oauth token" says to sign in.

Polls and acks may overlap; nothing locks. `state.json` keeps one entry per repository, and a poll saves its answer to an entry only if nobody wrote that entry while it read GitHub. An entry that did change (a delivery was acknowledged, or another poll finished first) keeps what it says, and the next poll looks at it again. The schedules, stalled and relays polls save the same way, and a relay fires a dispatch only if no other poll has written its entry since.
