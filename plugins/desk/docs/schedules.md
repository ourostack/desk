# Schedules

A schedule sends one prompt to a session every N minutes without the app's session automations. The app queues every run it misses while a session is busy and replays them back to back, and each replay is a full model turn. A schedule is due once however many intervals went by. Like [issue drains](issue-drains.md) and [webhooks](webhooks.md), Desk owns the part that decides and spends no model turn: `schedule poll` prints the wakes that are due, and whatever runs it (an always-on agent runtime) delivers them and reports back. The code is [schedules.js](../mcp/src/runtime/schedules.js) and the `schedule` command of [drains.js](../mcp/scripts/drains.js).

## Safety nets, never watchdogs

Use schedules for actual scheduled jobs or concrete missed-work conditions. A coordinator does not need its own timer merely because it has lanes ([`coordinating-lanes`](../skills/coordinating-lanes/SKILL.md#safety-nets-never-watchdogs-aint-no-rest-for-the-wicked)). Completion and review events keep the existing author with the work; process recovery belongs to the host, outside the worker that can fail. Pull ready work in the live turn rather than behind the next tick.

When recovery genuinely needs a schedule, the required safety net below is the alternative to a watchdog, not a requirement for each coordinator.

| Pattern | Cadence | Role | On wake |
| --- | --- | --- | --- |
| **Watchdog (forbidden)** | 5–15 min polling timer | Acts as the control loop | Stops working, wakes on a clock, peeks at status, logs "still waiting / all green", and goes back to sleep. |
| **Safety net (required)** | 30–60 min (default `45` min) | Crash/drop backstop outside the event-driven control loop | Catches dead lanes, dropped handoffs, or silent holds and **acts or refills capacity immediately** (use a zero-token `when` gate for pure checks; never an "all green" heartbeat). |

**An obsolete app watchdog needs retiring, not moving.** Keep real scheduled jobs. For missed work, first identify the concrete actionable condition and gate the existing check with `when` (below); copying an unconditional status prompt to Desk only moves the waste.

```sh
node <state>/ouroboros-skills/desk/drains/run.mjs schedule poll     # print the prompts that are due
node <state>/ouroboros-skills/desk/drains/run.mjs schedule ack ...  # report a prompt's delivery (each wake carries the exact command)
node <state>/ouroboros-skills/desk/drains/run.mjs schedule status   # one line per schedule: last sent, next run
```

`run.mjs` is the [runner that needs no checkout](issue-drains.md#a-runner-that-needs-no-checkout); `<state>` is `$XDG_STATE_HOME` (else `~/.local/state`).

## Config

`schedules.json` sits beside the drains' `config.json`, on the machine that runs the poll, and is never committed:

```json
{ "schedules": [
  { "name": "missed work", "session": "<session id>", "prompt": "Act on the detected unfinished work.", "everyMinutes": 45,
    "when": ["node", "<existing check>"] }
] }
```

`session`, `prompt` and `everyMinutes` (a whole number, 1 or more) are required; `when`, `whenEveryMinutes`, `whenTimeoutSeconds`, and `lease` are optional and described under [Gating a schedule with `when`](#gating-a-schedule-with-when) and [Scoped handoff cutovers with `lease`](#scoped-handoff-cutovers-with-lease). `name` defaults to the session id and must be unique, so give each schedule on one session its own. Static cutover fields (`cutover`, `cutovers`, `from`, `to`, `confirmedAt`, `transferredFrom`, `leaseToken`, `transferToken`) are rejected anywhere in `schedules.json` because only a verified exclusive Git lease transfer authorizes a cutover. An invalid entry fails the command with the reason; it is never dropped, because a dropped schedule would lose work. Editing a prompt takes effect at the next poll; changing `everyMinutes` counts the next run from that poll. `--config` and `--state` point the command elsewhere.

## How a schedule runs

- A schedule seen for the first time runs one interval later, not at once.
- A due schedule is offered once per poll with the same wake id until a delivery lands. Three missed intervals send one prompt, because the next run is counted from the delivery that landed, never from the missed one.
- If the runner cannot deliver (the session still has the last prompt queued, or the app refused), it reports the failure with `--error`, the schedule stays due and the same wake comes back with the next poll: one prompt waits, never a pile.
- Each wake names its prompt as `replaces`, so a runner that supports it takes an older copy of the prompt still queued in the session back before it sends the new one.

## Gating a schedule with `when`

A safety net that wakes a session every N minutes spends a full model turn even when nothing changed. Give the schedule a `when` command and the poll, which is plain code, decides first whether the prompt is worth a turn:

```json
{ "name": "epoch 3 safety net", "session": "<session id>", "prompt": "Safety net: recover stalled or dropped lanes and refill free capacity immediately.", "everyMinutes": 45,
  "when": ["node", "<state>/ouroboros-skills/desk/drains/gates/epoch-3.mjs"], "whenEveryMinutes": 5, "whenTimeoutSeconds": 30 }
```

`when` is an argv array, the program first, run directly with no shell, so a string such as `"node check.js"` is rejected with the entry named. Use a real executable (`node`, `git`, `gh`); on Windows a `.cmd` shim is not one. The poll runs it when the schedule is due, with the poll's own working directory and environment, no stdin, and a timeout of `whenTimeoutSeconds` (a whole number of seconds, default 30). What its exit means:

| Exit | The poll |
| --- | --- |
| 0 | Delivers the prompt with the command's stdout, trimmed and cut at 2048 characters, appended as `Why now: …`. Empty output adds nothing. |
| 1 (with empty stderr) | Skips quietly: nothing is sent, status records `skipped (when: nothing to do)` and the time, and the gate runs again one interval on. |
| 1 with stderr, anything else, a timeout, or a command that cannot start | Delivers the prompt with a `Note:` saying the gate failed and why (the exit code, the timeout, the start error and the first line of its stderr), so a broken gate never silences a safety net. |

`schedule status` shows the gate's last result on the schedule's line, such as `last gate: skipped (when: nothing to do) 3m ago`.

`whenEveryMinutes` (a whole number, 1 or more) runs the gate more often than the prompt may go out: with `"everyMinutes": 45, "whenEveryMinutes": 5` the gate is checked every 5 minutes, and the prompt goes out at most every 45. After a delivery the gate is not run again until `everyMinutes` have passed, then it is checked every `whenEveryMinutes` until it says go. Without it, the gate runs once per `everyMinutes`.

The rest is unchanged: a delivered prompt is one wake with one id until the runner reports it landed, and a runner that holds it gets the same wake and the same `Why now:` text back with the next poll, without the gate running again. Write a gate that only reads, because it runs on every due poll and a failure of the gate costs the cheap path, not the safety net.

## Scoped handoff cutovers with `lease`

Add `"lease": { "card": "<card>" }` to a schedule entry to bind that schedule alone to an exclusive card lease stored on the shared Git authority in `keepers.json` (see [Planned handoff transfer boundary](keep-the-work-moving.md#planned-handoff-transfer-boundary)). Only `"card"` is allowed inside `lease`; `schedules.json` never names a separate lease repository or static cutover fields.

```json
{ "name": "epoch 3 safety net", "session": "<predecessor session id>", "prompt": "Safety net: recover stalled or dropped lanes and refill free capacity immediately.", "everyMinutes": 45, "lease": { "card": "work/epoch-3" } }
```

When a lease-bound schedule becomes due, `schedule poll` reads `refs/leases/<sha256(card)>` read-only from the `repo` remote in `keepers.json` and behaves strictly by verified lease state:

- **Predecessor still owns the card:** `schedule poll` emits the ordinary wake for `session` with no `cutover` field.
- **Verified single-hop planned handoff (`drains leases handoff` then `drains leases accept`):** when `refs/leases/<sha256(card)>` proves `session` transferred the card exclusively to the current owner with `hostRelease: "released"`, reconciled fenced effect readback, non-future monotonic timestamps, and an intact Git commit chain (`fromToken` -> `transferToken` -> current commit), `schedule poll` emits the wake for `session` carrying `"cutover": { "from": "<session>", "to": "<successor>", "confirmedAt": "<acceptedAt>", "schedule": "<schedule name>" }`, `seenAt`, and `replaces`. Shepherd verifies the session lineage, withdraws stale queued copies from the predecessor, and delivers to the successor.
- **Verified abrupt-loss recovery (`drains leases recover`):** pin the host's trusted Shepherd Ed25519 recovery public key(s) in `"recoveryPublicKeys"` of `keepers.json` (each an absolute PEM file path or SPKI PEM string). When `refs/leases/<sha256(card)>` proves either direct verified abrupt recovery (`session -> C`) or one verified planned handoff followed by one verified abrupt recovery (`session -> B -> C`) with intact `fromToken -> recoveryToken -> current` commit ancestry, Ed25519-verified `shepherd-ed25519-v1` receipt(s) under `"recoveryPublicKeys"` (`kind: "abrupt"`, `hostRelease: "released"`, `loss: "verified"`, matching `schedule` when the receipt pins one), and live-verified frozen fenced-destination readback covering every prior fenced destination, `schedule poll` emits the wake for `session` carrying `"cutover": { "from": "<session>", "to": "<C>", "confirmedAt": "<recoveredAt>", "schedule": "<schedule name>" }`, preserving original `seenAt` and delivering once. Without pinned `"recoveryPublicKeys"`, or on plain `drains leases take` or unverified second-hop planned chains (`A -> B -> C`), `schedule poll` holds fail-closed (`recovery_public_key_required` / `owner_mismatch` / `predecessor_mismatch`).
- **Unrelated schedules stay isolated:** schedules without `lease`, or bound to a different card, never inherit a cutover even when they target the same predecessor `session`.
- **Fail-closed holds:** when the bound card is `transferring`, `transfer_held`, or `recovery_held`, when `keepers.json` lacks a shared Git `repo` or cannot be parsed, when the remote ref is missing, unreachable, or corrupt, or when ownership, timestamps, readback fencing, receipt integrity, or commit lineage fail verification (including multi-hop planned chains whose immediate predecessor differs from `session`), `schedule poll` emits no wake for that schedule, adds a `{ "decision": "held", "session", "seenAt", "at", "reason", ... }` entry to `decisions` with the recovery command, and records the hold for `schedule status`.
- **Owed work is retained and delivered once:** a schedule that becomes due while held keeps its owed timing (`seenAt`) and any `when` output across repeated holds. Once the handoff finishes, the next poll emits that owed wake once with `cutover`, and `schedule ack` clears it so later polls never duplicate it.

## Running it from Ouroboros

Give the always-on runtime a [wake runner](https://github.com/ourostack/ouroboros/blob/main/docs/app-sessions-sense.md#wake-runners) in the app-sessions sense's `wakeRunners`, with `"delivery": "immediate"`: a prompt lands at the next turn boundary without interrupting a turn in flight, and the runner still sends at most one prompt per session. Don't use `"enqueue"`, because it waits for the session's whole run to end, and a coordinator with a long-running background subagent counts as busy for that whole run, so a safety net can arrive hours late.

```json
{ "name": "schedules", "command": ["<node>", "<state>/ouroboros-skills/desk/drains/run.mjs", "schedule", "poll"], "everySeconds": 60, "delivery": "immediate" }
```

`ouro status` then lists each schedule under the runner: its cadence, when it last landed and when it runs next.

## When a session has no Desk tools

A Copilot runtime can come up without Desk's plugin in two ways: the app starts it on its own with no plugins, or Agency skips `desk@release` because GitHub rate-limited its version lookup (HTTP 403), which a reboot that resumes many sessions at once can cause; Agency then keeps the other plugins from their cached copies but not Desk. Sessions it serves then have no `desk-*` tools, hooks or boot text, and nothing inside such a session can say so. `node <state>/ouroboros-skills/desk/drains/run.mjs runtimes status` lists those runtimes by pid and says how to recover: resume each affected session through Agency after the GitHub quota resets (`gh api rate_limit`), which starts its runtime with Desk's plugin, or start a new session. Waiting does not bring the tools back, and the Copilot app never needs restarting for this.
