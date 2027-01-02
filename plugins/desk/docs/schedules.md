# Schedules

A schedule sends one prompt to a session every N minutes without the app's session automations. The app queues every run it misses while a session is busy and replays them back to back, and each replay is a full model turn. A schedule is due once however many intervals went by. Like [issue drains](issue-drains.md) and [webhooks](webhooks.md), Desk owns the part that decides and spends no model turn: `schedule poll` prints the wakes that are due, and whatever runs it (an always-on agent runtime) delivers them and reports back. The code is [schedules.js](../mcp/src/runtime/schedules.js) and the `schedule` command of [drains.js](../mcp/scripts/drains.js).

## Safety nets, never watchdogs

Use schedules for actual scheduled jobs or concrete missed-work conditions. A coordinator does not need its own timer merely because it has lanes ([`coordinating-lanes`](../skills/coordinating-lanes/SKILL.md#safety-nets-never-watchdogs-aint-no-rest-for-the-wicked)). Completion and review events keep the existing author with the work; process recovery belongs to the host, outside the worker that can fail. Pull ready work in the live turn rather than behind the next tick.

| Pattern | Cadence | Role | On wake |
| --- | --- | --- | --- |
| **Watchdog (forbidden)** | 5–15 min polling timer | Acts as the control loop | Stops working, wakes on a clock, peeks at status, logs "still waiting / all green", and goes back to sleep. |
| **Safety net (when recovery needs a schedule)** | 30–60 min (default `45` min) | Crash/drop backstop outside the event-driven control loop | Catches dead lanes, dropped handoffs, or silent holds and **acts or refills capacity immediately** (use a zero-token `when` gate for pure checks; never an "all green" heartbeat). |

**An obsolete app watchdog needs retiring, not moving.** Keep real scheduled jobs. For missed work, first identify the concrete actionable condition and gate the existing check with `when` (below); copying an unconditional status prompt to Desk only moves the waste.

```sh
node <state>/ouroboros-skills/desk/drains/run.mjs schedule poll     # print the prompts that are due
node <state>/ouroboros-skills/desk/drains/run.mjs schedule ack ...  # report a prompt's delivery (each wake carries the exact command)
node <state>/ouroboros-skills/desk/drains/run.mjs schedule status   # one line per schedule: last sent, next run
```

`run.mjs` is the [runner that needs no checkout](issue-drains.md#a-runner-that-needs-no-checkout); `<state>` is `$XDG_STATE_HOME` (else `~/.local/state`).

## Config

For one owner, keep using `schedules.json` beside the drains' `config.json` in `<state>/ouroboros-skills/desk/drains/`. Keep the files on the machine that runs the poll and out of Git. Every schedule file has the same format:

```json
{ "schedules": [
  { "name": "missed work", "session": "<session id>", "prompt": "Act on the detected unfinished work.", "everyMinutes": 45,
    "when": ["node", "<existing check>"] }
] }
```

`session`, `prompt` and `everyMinutes` (a whole number, 1 or more) are required; `when`, `whenEveryMinutes` and `whenTimeoutSeconds` are optional and described under [Gating a schedule with `when`](#gating-a-schedule-with-when), and `alertOnly` (true or false) under [Alert-only schedules](#alert-only-schedules). `name` defaults to the session id and must be unique across all files. Editing a prompt takes effect at the next poll. Changing `everyMinutes` counts the next run from that poll, except when an alert is waiting for delivery. That alert keeps its wake and receipt, and the new interval counts from delivery.

### Let each repository own its schedules

Create `schedules.d/` beside `schedules.json`. Give each installer one file, for example `schedules.d/builds.json` or `schedules.d/issues.json`. Write a hidden draft and rename it over that installer's file. Only give trusted installers write access: `when` commands run as the poll user.

One `schedule poll` reads `schedules.json` first if present, then the visible files ending in `.json` directly inside `schedules.d/` in filename order. No original file is required. Desk ignores hidden files, other extensions and nested contents. Use a real directory and regular files: a link in place of the directory or a matching file fails the command.

`--config` pointing to another `schedules.json` uses its neighboring `schedules.d/`. Windows matches these paths and the `.json` extension regardless of case. A different filename outside `schedules.d/` still defines an entire independent set, so give it its own `--state` file.

`schedule status --config <path>/schedules.d/builds.json` inspects just that owner, even if another file is broken. `schedule poll` with the same selection checks the entire collection first, including `schedules.json`, because a duplicate name could claim another owner's waiting run. This check also applies with `--state`. Only the selected owner's gates run and only that owner's wakes can go out. Desk withdraws stale offers it sees across the collection. Use the full poll for the runner so it also removes state for deleted schedules.

A wake's `done` command carries the poll's `--config` and `--state` overrides. Use that exact command. `schedule ack` checks the latest state and the whole schedule collection before recording the receipt. If it sees another schedule changed or removed, it withdraws that schedule's stale offer too.

Run `schedule status` to check the entries and their files. Desk identifies both files for a duplicate name and the file to repair for a broken or unreadable entry. Either error stops `status` and the entire poll before any gate runs, wake goes out or state changes. Desk holds receipts until it can verify the offer. Fix the named files and run `schedule status` again.

### Move a schedule without losing a run

Copy the entry to its new file **before** removing the old copy. Keep its name (or the same session ID if unnamed) and interval. Use the same runner and `schedules-state.json`. Run `schedule status` to check the new location.

Polling can continue through a copy-first move. A poll that sees both copies reports a duplicate and leaves state untouched for the next poll. If the destination was already read when the entry moved, Desk checks the files again before dropping any saved run. Desk keeps the next run, waiting occurrence, retry and cooldown by name and updates saved repair advice at the next poll.

A name missing from both reads in one poll counts as removed. Deleting first or moving the same schedule repeatedly during one poll can leave it missing on both reads.

## How a schedule runs

- A schedule seen for the first time runs one interval later, not at once.
- A due schedule is offered once per poll with the same wake id until a delivery lands. Three missed intervals send one prompt, because the next run is counted from the delivery that landed, never from the missed one.
- If the session is busy, the app is closed or delivery is uncertain, the runner reports the outcome with `--error`. An unchanged schedule stays due and the same wake comes back with the next poll; a gated one only [for a while](#gating-a-schedule-with-when). If an earlier attempt has no receipt or its outcome is uncertain, delivery stays unconfirmed even when a retry finds the session busy or archived. Only a successful receipt for the current wake confirms delivery. Acknowledging the owner's alert does not count.
- Each scheduled prompt names its text as `replaces`, so a runner that supports it takes an older copy of the prompt still queued in the session back before it sends the new one.
- The prompt also carries `nextAt`, the due slot it belongs to, and `occurrence`, an id made from the schedule's name and `nextAt` only. A runner that delivered a wake and lost the ack can recognize the same run across edits and avoid sending it twice.

### Which offer landed?

Scheduled prompts and alert-only notifications carry `"receipt": "desk-schedule-v1"` and a unique `id`. An unchanged retry keeps the same `id` across Desk releases. If a poll or acknowledgement sees the schedule removed or its prompt, destination, alert mode or gate changed, the old `id` cannot confirm delivery again, even if the edit is undone. A replacement for the same due slot gets a fresh `id` and keeps `occurrence`.

Only a recorded delivery returns `ok: true`, `changed: true` and the exact `id` in the JSON from `schedule ack`. An error report can change state but never returns that proof. A repeated or stale acknowledgement returns `changed: false`. If the waiting offer predates this protocol or its evidence is incomplete, Desk holds that offer without sending a replacement.

### When an alert is held

Check the delivery history and `schedule status`. **Do not resend the held alert or run its callback.** A hold is about one delivery, not the schedule. The first poll reserves a notice for `alertSession` or the keeper, naming the schedule and its last confirmed send. If there is no distinct owner, `schedule status` asks for one. A missing or uncertain receipt never triggers another notice.

`when` continues on its normal interval, or sooner after a check that [couldn't look](#gating-a-schedule-with-when), and `schedule status` gives that check's reason. An unchanged report or a quiet check sends nothing. A new report gets its own due time, occurrence, queue prefix and `done` command. Use that exact command: neither its receipt nor the owner's spends the held alert. If the saved check time is missing or contradicts the report, the first poll starts a new check interval. An ungated schedule has no new finding to distinguish.

For an ordinary `when` check, print one finding per line and keep its text stable. While an alert is held, Desk sends only new nonempty lines together in one prompt. If A was held, then the gate prints A and B, only B goes out. B alone does not send again. `alertOnly` still exposes just one sanitized line. Switching modes does not turn an earlier notification into an instruction. Desk does not interpret lists or changing deadlines inside a line.

If the old report is missing, the first check establishes a baseline. The follow-up record lives under ` held: <name>` (with a leading space) in the same state file. It keeps each finding's identity across restarts and quiet checks. Retirement moves that record to ` retired: <name>`. Late receipts still belong to their own findings. They cannot move the last confirmed send backwards or settle a later held alert, which gets its own owner notice.

A refused receipt is not proof the send failed. For an uncertain **follow-up**, check the recipient's history. If Shepherd recorded a late landing, [authorize its receipt](#confirm-one-finding-that-landed-late). Only if you confirm it never arrived, run that follow-up's exact `done` command with `--error "not delivered"` to release just its findings for another check. Never use the original held alert's command.

If the [launcher](issue-drains.md#a-runner-that-needs-no-checkout) discards a poll before printing it, Desk can recover the unsent findings and notices. It checks the owner again before sending. If the destination changed, the old message stays withdrawn and the next check can offer the finding to the new destination. A missing reply alone never permits another send.

### Confirm one finding that landed late

Use `schedule status` on the runner's home, even if the original alert was retired. Match the finding's occurrence to the original `remote` entry in `shepherd wakes status --json`. It must be `landed` with `no current offer authorizes this receipt`. Use its full `offerId`, not the finding's wake ID. Keep the output private.

```sh
node <state>/ouroboros-skills/desk/drains/run.mjs schedule confirm --occurrence <full-occurrence> --offer <original-offerId>
```

Use the original poll's `--config` and `--state` overrides. This requires a local Shepherd with check-only schedule receipts. Without that support, the command refuses and the finding stays held. A regular poll cannot confirm the finding.

Desk uses the Shepherd that Housesitter installed, or else the `shepherd` command on `PATH` or in `~/.local/bin`, which is where `shepherd install --cli` puts it. To choose another, set `DESK_DRAINS_SHEPHERD` to the full path of its `bin/shepherd.mjs` or of its installed command. A refusal names the Shepherd Desk found and its version.

If you lost the reply, run the same command again. A finding that offer already confirmed answers `"changed": false`. If the first run was cut off, the repeat can be refused even though the receipt was recorded: `schedule status` lists the finding only while it still needs confirming.

Desk matches the saved finding, destination and callback when Shepherd checks the landing. Only Shepherd can check the original session without sending and run the pinned callback on a fresh match. Desk never queues a replacement or runs the callback itself.

Check both status reports again. The finding should no longer need confirmation and the landing should leave Shepherd's open offers. If either side cannot verify the offer, leave it held. Do not replay the message or run `done` yourself.

### Give up one legacy run without delivery credit

Use this only to abandon a waiting gated run whose landing Shepherd recorded but whose old 16-character wake key cannot prove a receipt. **The message landed. Do not resend it or run its callback.** The original release must be absent. Polls and upgrades leave this decision to you.

1. Use the updated Desk and [local Shepherd](#confirm-one-finding-that-landed-late) on the runner's home. Run `node <state>/ouroboros-skills/desk/drains/run.mjs schedule status` and `shepherd wakes status --json`. Pass the original poll's `--config` and `--state` overrides to every Desk command. Find the original `remote` entry with `phase: "landed"` and its blocked copies. Check the name, session and due time. Treat the output as private.
2. For `receipt: "missing"`, run `node <state>/ouroboros-skills/desk/drains/run.mjs schedule retire --occurrence <full-occurrence> --offer <original-offerId>` with those same overrides. If `schedule status` says the record omits `receipt`, add `--omitted-receipt` to that command and any retry. This flag requires the field to be absent; it never substitutes a receipt. Use the original UUID, never the wake key or a blocked copy's ID.
3. Check `schedule status` again for the next gate check. Retirement gives the old run no delivery credit. It schedules a fresh check one interval later, respecting any cooldown from a newer confirmed delivery. A newer finding keeps its own receipt and is not offered again by retirement. The result says `missing-legacy-proof`. Only `schedule ack` can issue a receipt.

Desk and Shepherd check the exact outstanding debt, destination, cached message and release callbacks. The old key cannot establish the history of earlier edits. A receipt, a changed offer or an attempted replacement stops the operation. If a follow-up record exists, Desk must be able to verify it before retiring the run, so an earlier finding cannot go out twice. If interrupted, repeat the same retirement command. Shepherd's `retirements` shows `prepared` until both sides finish. A retry cannot spend a later run or move the check a second time.

## When the session is archived or deleted

Change `session` in the file named by `schedule status` to a live successor. Keep `name` unchanged. If you left it out, set `name` to the old session ID so Desk keeps the waiting run. The next poll checks `when` again and uses the new destination.

Desk holds the prompt only when the runner identifies the destination as archived or deleted. A session missing from the sidebar can still be live, so `archived or missing` keeps the prompt due for retry. Changing the prompt, mode or gate withdraws the old prompt but leaves the owner alert in place while that destination is blocked.

The alert names the schedule, session, elapsed wait and fix. It goes to the owner session in [keepers.json](keep-the-work-moving.md#4-the-keeper-outside-agent-sessions) beside `schedules.d/` and `schedules.json`. To designate a different recipient or run without a keeper, set `"alertSession": "<owner session id>"` on the schedule. If the owner is missing, is the failed session or has also been archived, `schedule status` asks for a reachable recipient. Desk never guesses from a session title.

Shepherd uses `occurrence` to remember where to send an alert on another Mac. Desk bases it on the schedule name, the wake that failed and the owner session. Retries to that owner keep the same `occurrence`. After confirmed non-delivery, a replacement owner gets a new one. The waiting prompt keeps its original `occurrence` for the successor.

Use `schedule status` for inspection. `schedule poll` reserves the alert for delivery. If delivery fails, the runner's `--error` report allows another attempt. If the receipt is missing or delivery is uncertain, Desk holds the alert even if you change the owner. Check the original recipient session. Only if you confirm the alert never arrived, run `schedule ack --name "<schedule>" --wake "<offered>" --error "not delivered"` using the schedule's `offered` value in `schedules-state.json`. If the alert arrived, omit `--error`. Neither acknowledgement spends the scheduled prompt.

`schedule status` and the poll's `errors` give the same fix. A digest reading `schedules-state.json` can show `targetGone.fix` when present and measure the wait from `owedAt`. Polling alone cannot change a destination.

Before `archive_session`, Desk's Copilot hook names the local schedules that still point to that session. When `get_session` verifies a successor's first reply, Desk offers its ID for the switch. Neither hook edits the schedule.

## Gating a schedule with `when`

A safety net that wakes a session every N minutes spends a full model turn even when nothing changed. Give the schedule a `when` command and the poll, which is plain code, decides first whether the prompt is worth a turn:

```json
{ "name": "epoch 3 safety net", "session": "<session id>", "prompt": "Safety net: recover stalled or dropped lanes and refill free capacity immediately.", "everyMinutes": 45,
  "when": ["node", "<state>/ouroboros-skills/desk/drains/gates/epoch-3.mjs"], "whenEveryMinutes": 5, "whenTimeoutSeconds": 30 }
```

`when` is an argv array, the program first, run directly with no shell, so a string such as `"node check.js"` is rejected with the entry named. Use a real executable (`node`, `git`, `gh`); on Windows a `.cmd` shim is not one. The poll runs it when the schedule is due, with the poll's own working directory and environment, no stdin, and a timeout of `whenTimeoutSeconds` (a whole number of seconds, default 30). What its exit means:

| Exit | The poll |
| --- | --- |
| 0 | Offers the prompt with the command's stdout, trimmed and cut at 2048 characters, appended as `Why now: …`. Empty output adds nothing. |
| 1 (with empty stderr) | Skips quietly: nothing is sent, status records `skipped (when: nothing to do)` and the time, and the gate runs again one interval on. |
| 75 with stderr | For a gate that couldn't read what it checks, such as when GitHub refuses. Nothing is sent, status records `couldn't look, so nothing was sent` with the first line of stderr, and the gate runs again in 5 minutes, or one interval on if that's sooner. Desk never escalates this, so a gate that keeps being refused must exit another way once that has gone on too long. |
| 1 with stderr, 75 without it, anything else, a timeout, or a command that cannot start | Offers the prompt with a `Note:` saying the gate failed and why (the exit code, the timeout, the start error and the first line of its stderr), so a broken gate never silences a safety net. |

`schedule status` shows the gate's last result on the schedule's line, such as `last gate: skipped (when: nothing to do) 3m ago`. A gate can pass or fail before the runner sends anything. Only a successful receipt updates `last sent`.

`whenEveryMinutes` (a whole number, 1 or more) runs the gate more often than the prompt may go out: with `"everyMinutes": 45, "whenEveryMinutes": 5` the gate is checked every 5 minutes, and the prompt goes out at most every 45. After a delivery the gate is not run again until `everyMinutes` have passed, then it is checked every `whenEveryMinutes` until it says go. A prompt that went out only because the gate failed found nothing, so it doesn't hold the gate back: the gate still runs every `whenEveryMinutes`, a finding goes out at once, and only another failure waits out `everyMinutes`. Without it, the gate runs once per `everyMinutes`.

An unconfirmed offer that Desk can still verify is different from a [held alert](#when-an-alert-is-held). For 20 minutes, or one check interval if that's longer, the runner gets the same wake and the same `Why now:` text back with the next poll, without the gate running again. Changing that text under the same occurrence could prevent the runner from confirming a delivery that already landed. After that the old wake is never offered again. Desk reads the destination session's own history (`session-state/<id>/events.jsonl` under the Copilot home) before each check:

- If the exact message is there, Desk records that landing, as a receipt would.
- If it isn't, the read reached back past the offer and the session's last turn had ended, and 20 more minutes have passed so no send of it can still be under way, Desk releases the offer.
- Otherwise the offer stays unconfirmed in `schedule status`.

Either way the gate runs again on its interval, and a new report gets a new wake id. Write a gate that only reads, because it runs on every due poll and a failure of the gate costs the cheap path, not the safety net.

## Running it from Shepherd

Add a [Shepherd wake runner](https://github.com/ourostack/shepherd#wakes) to `runners` in `~/.config/shepherd/wakes.json` with `enabled` set to `true` on the file. Use `"delivery": "immediate"` so a prompt lands at the next turn boundary without interrupting a turn in flight. With `"enqueue"`, a coordinator with a long-running background subagent can wait hours for a safety net.

```json
{ "name": "schedules", "command": ["<node>", "<state>/ouroboros-skills/desk/drains/run.mjs", "schedule", "poll"], "everySeconds": 60, "delivery": "immediate" }
```

`shepherd wakes` shows the runner's status. Use `schedule status` for the full list.

## Running the same schedules on several hosts

Give every runner the same claims folder with `--claims <folder>` on `schedule poll`. Each wake's `done` command carries the flag, so the acknowledgement records into the same folder. Leave the flag out on a single host: without it nothing below applies.

- **One runner per due run.** The first runner to offer a due run claims it in `schedule-claims.json` in that folder. The others stand down, and `schedule status` says `claimed by another runner since <time>`. A runner that stops polling gives the claim up after two check intervals or an hour, whichever is longer, and another runner then checks the schedule afresh.
- **The claim records the delivery first.** An acknowledgement writes the delivery into the claim before the runner's own state. If the runner's own record of the receipt is lost, its next poll takes the delivery from the claim and sends nothing again. The other runners count their next run from the same delivery.
- **No stale reports.** A runner retrying an unconfirmed gated offer runs the `when` check again once the offer is one check interval old, instead of resending the old `Why now:` text. A new report gets a new wake id. The destination's history settles the old offer as it does for [one runner](#gating-a-schedule-with-when).
- **A blocked destination reaches every runner.** If the destination is archived or deleted and no owner can be told, every runner's `errors` and `schedule status` name the schedule, the session and the fix.

## When a session has no Desk tools

A Copilot runtime can come up without Desk's plugin in two ways: the app starts it on its own with no plugins, or Agency skips `desk@release` because GitHub rate-limited its version lookup (HTTP 403), which a reboot that resumes many sessions at once can cause; Agency then keeps the other plugins from their cached copies but not Desk. Sessions it serves then have no `desk-*` tools, hooks or boot text, and nothing inside such a session can say so. `node <state>/ouroboros-skills/desk/drains/run.mjs runtimes status` lists those runtimes by pid and says how to recover: resume each affected session through Agency after the GitHub quota resets (`gh api rate_limit`), which starts its runtime with Desk's plugin, or start a new session. Waiting does not bring the tools back, and the Copilot app never needs restarting for this.

## Alert-only schedules

Some sessions must get an alert and nothing they could act on: no instruction, and no raw gate output. Set `"alertOnly": true` on the schedule and its wake's `message` comes from one fixed template, never from `prompt` and never from the gate's stderr or more than one sanitized line of its stdout:

```text
Alert from schedule "<name>" (occurrence <occurrence>, due <nextAt>). <reason> This is a notification only: it carries no instruction or authority.
```

| The schedule | `<reason>` |
| --- | --- |
| Has no `when` gate | `It is due.` |
| Its gate exits 0 | `Gate checked at <time>. The condition may have changed. Condition: <line>.`, where `<line>` is the first non-empty line of the gate's stdout, NFKC-normalized, with everything outside printable ASCII (control characters, ANSI codes) and the characters `` ` `` `<` `>` `[` `]` `\|` `*` `_` `!` removed, whitespace collapsed and cut at 160 characters ending in `...`. If nothing is left, the condition reads `Condition: (the gate gave no reason).` |
| Its gate exits 1 with stderr, exits 75 without it, exits anything else, times out or cannot run | `Gate attempt finished at <time>. The gate could not be evaluated (<kind>); its output is withheld.`, where `<kind>` is `exit <n>`, `timeout` or `error`. |

A gate that exits 1 with empty stderr, or 75 with a reason on stderr, still sends nothing. The wake carries `"alertOnly": true`, and its `replaces` is the template's stem, `Alert from schedule "<name>"`, so a runner takes back an older alert still queued in the session. The wake `id`, `occurrence`, `nextAt`, the ack and the owner alert when the session is archived work as for any schedule. `schedule status` keeps the gate's full result on this machine and marks the schedule `alert only`. Without `alertOnly`, or with `false`, the wake uses the regular prompt.

The check time is when the attempt finished, in UTC, even if the gate failed. If the clock moves backward during the check, the alert says `Gate check time unknown` instead of giving a timestamp. A retry keeps the original report, even if its deadline has passed. While delivery is unconfirmed, `schedule status` marks the report stale after one check interval (`whenEveryMinutes`, otherwise `everyMinutes`) or says the check time is unknown. This measures the report's age; Desk does not interpret deadlines in gate text.

If a new gate skips a retry, changing the check interval moves the next check by counting the new interval from the poll that skipped it. Removing a gate withdraws its waiting report. The next offer uses the due notice and a fresh `id`.
