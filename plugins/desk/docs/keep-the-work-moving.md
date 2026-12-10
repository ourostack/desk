# Keep the work moving

Desk enforces [keep the work moving, and count only what ships](stalled-nudges.md) from outside the agent: an agent can't quietly stop, and can't look busy instead of working. Each part below lists how an agent could game it and the test that shows it can't.

## 1. The turn-end gate

Code: [turn-end-gate.cjs](../hooks/lib/turn-end-gate.cjs) (and shared [wake-state.cjs](../hooks/lib/wake-state.cjs)), registered as its own gate-only entrypoint, [turn-end.cjs](../hooks/turn-end.cjs), on Claude `Stop` and Copilot `agentStop` (3 s host timeout; the gate runs in a child process that is killed at a 1.5 s internal deadline, so blocked synchronous work still ends as `unverified: deadline`; the host's own timeout enforcement is unverified). It starts no factory capture, worker or Desk runtime (only its own short-lived gate child), so #1016's no-factory-per-turn rule holds; any failure prints `[desk-turn-end] unverified: <reason>` and never blocks. It reads the session's own transcript. A session whose focused card is open (not `done`, `cancelled`, archived or still `drafting`, which the intake check owns) records its turn closure structurally through `task_focus({ turn_end: ... })` so operator-facing replies never carry a machine `Ending:` suffix:

```text
task_focus({ turn_end: { kind: "done", shipped: "<PR or run URL or commit sha this session produced>" } })
task_focus({ turn_end: { kind: "waiting", on: "<named event>", wake: "<automation id from save_session_automation or get_session_automation>", expires: "<ISO time within 7 days>", blocks: "<what cannot move>" } })
task_focus({ turn_end: { kind: "blocked", on: "<named person>", resume: "<exact step that restarts the work>" } })
task_focus({ turn_end: { kind: "no_ready_work", checked: "<where you looked for ready work>" } })
```

For backward compatibility, a turn with no `task_focus({ turn_end })` call still accepts a legacy `Ending:` line; the gate's correction prompt asks only for `task_focus({ turn_end })` and instructs agents never to put an `Ending:` line in the reply. Headless lanes (which have no MCP tools) continue to use `Ending:` lines in their output file.

Evidence is strict. Work counts only from one simple `gh pr create`/`gh ouro-pr` whose result ends in a bare PR URL, or one `git commit` whose result has its `[branch sha]` line, made after the card was focused and credited to that card (following `task_update` moves and `track_update` renames); quoted, compound, wrapped, dry-run or already-existing results count for nothing and are named in the correction. A wake counts from a `save_session_automation` receipt carrying a UUID automation id for this session — one-shot (`once`) wakes require a future `nextRunAt`, while recurring (`minutes`, `daily`, `weekly`, `cron`) wakes saved with a future initial `nextRunAt` stay valid across subsequent scheduled wake turns up to 7 days unless cleared, replaced, or invalidated by `get_session_automation`. A `get_session_automation` result confirms an active future wake (preserving the original card owner if previously saved in this session, and ignoring stale reads that started before a newer save or clear) or clears tracked wakes when reporting no active automation. Other registrars are unsupported. Limits: the receipt shape is observed only in historical session records, not in a live hook transcript; whether hosts honor `block` on Stop/agentStop or the timeouts is unverified; the transcript is read only up to the stop event; no GitHub check runs in the hook.

Headless lanes (no hooks, no transcript) call the same module as a command: `node plugins/desk/hooks/lib/turn-end-gate.cjs check --session <id> --evidence-file <output.txt> --pr-head <branch> --card <task card> --since <job start, ISO 8601> --repo <owner/repo>`. It exits 0 for a verified ending that is recorded in the ledger, 10 with the resume text when the work did not ship, 2 on a bad call, and 3 (naming the ledger folder on stderr) when an otherwise accepted ending could not be recorded because the ledger cannot be written; the work is unchanged then, so check the folder and rerun the check rather than redoing the work. A rejected ending still exits 10 with its resume text on stdout, which also notes that the ledger folder is not writable (that attempt was not appended). A launcher that treats any exit other than 0 and 10 as a failure already handles 3. Because the output file is the agent's own words, `done` counts only when GitHub shows an open or merged pull request for the branch (a closed, unmerged one does not) that was created at or after `--since`, the start of the job (a resumed run passes the job's original start, so its own earlier PR still counts; an earlier job's PR on a reused branch name does not), the ledger records `--card` (the task card, such as `work/task`, never the branch) so a merged pull request counts for that card, and `waiting` is refused: a headless lane has no registered wake to check. The caller owns the resume cap.

Any other ending is corrected once, with this text. The correction is spent once per turn (`stop_hook_active` or an earlier correction means the turn ends and the ledger records `unverified`), so it can't loop. "No ready work" is a valid ending, so no agent has to invent work. Every ending is appended to `<state>/ouroboros-skills/desk/turn-ends/<session>.jsonl`, which the runner outside agent sessions reads (waits' expiry, "no ready work" audits).

| How an agent could game it | What stops it (test in [turn_end_gate.test.js](../../../tests/desk/mcp/__tests__/factory/turn_end_gate.test.js)) |
|---|---|
| Cite a wake that doesn't exist | `wake:` must be an id a schedule, automation or watch tool of this session returned or was given; an invented id, or one only echoed by `bash`, is corrected |
| Wait with a far or past expiry | `expires:` must be in the future and within 7 days; longer is a person's decision (`blocked`) |
| Say `done` with a made-up link | `shipped:` must appear in a tool result of this session; typed links and hashes are corrected |
| Block on "CI", "me" or "the user" | `blocked` needs a named person and a resume step |
| Skip the gate by never declaring a card | Not caught here: a session with no focused card has no job. The runner outside agent sessions (part 4) checks sessions with open pull requests regardless |
| Say "no ready work" to stop | Allowed and recorded with where it looked; the runner compares it against the roadmap's ready list |
| `done` that did not really ship | The gate only checks the claim is this session's own; shipped evidence is verified against GitHub by part 2 |

## 2. Progress from outcomes

Code: [outcomes.js](../mcp/src/runtime/outcomes.js), tests in [outcomes.test.js](../../../tests/desk/mcp/__tests__/runtime/outcomes.test.js). `progressOf` counts, for a card, only a pull request that GitHub says is merged (each once) and an acceptance check that passed on a named version. It reads the turn-end ledger, so a `done` ending is checked against GitHub, not taken at its word.

| How an agent could game it | What stops it |
|---|---|
| Send messages, commit, or stay "busy" | None of them is an input; the "waiting", "blocked" and "no ready work" endings add nothing either |
| Claim an unmerged or unknown pull request, or a bare sha | Listed as `unverified` with why, count stays 0 |
| Claim the same pull request again, or another card's | Counted once; other cards' endings are ignored |
| Report an acceptance pass with no version | Needs a check name and a version, and `passed: true` |

## 3. Ownership with expiring leases

Code: [leases.js](../mcp/src/runtime/leases.js), tests in [leases.test.js](../../../tests/desk/mcp/__tests__/runtime/leases.test.js). `drains leases take --card <card> --owner <session> --repo <owner/name> --branch <branch>` records a claim in `claims.json`; `drains leases status` lists each as `held`, `lapsed` (nothing pushed for two hours since the claim or the last push) or `ownerless` (its session's history shows it ended or is gone). The last push is GitHub's own event time for the branch, which an agent cannot backdate the way it can a commit date.

| How an agent could game it | What stops it |
|---|---|
| Send messages or rerun to keep a claim alive | Neither is an input; only a push GitHub recorded renews |
| Claim the card again to restart the clock | A held card is not retaken and keeps its original start, for its owner and anyone else |
| Write a later `claimedAt`, a future push time or a `renewedAt` into the file | Times in the future count for nothing, and unknown fields are ignored |
| Keep a dead session's claim as a placeholder | An ended or missing owner history makes it `ownerless`, so it can be taken |

## 4. The keeper outside agent sessions

Code: [keepers.js](../mcp/src/runtime/keepers.js), tests in [keepers.test.js](../../../tests/desk/mcp/__tests__/runtime/keepers.test.js). `run.mjs keepers check` (the same launcher as `stalled`) spends no model turn. Each run shows this host's heartbeat under `<state>/ouroboros-skills/desk/heartbeats/<host>.json`, reads the turn-end ledger and the leases, reads each peer's heartbeat over `ssh` (no prompt), and lists what needs a job:

- `wait_expired`: a wait's expiry passed and nothing ended it afterwards.
- `wait_renewed`: three waits in a row on the same thing, even unexpired.
- `unverified_end`: the gate could not verify the last ending.
- `lease_lapsed`, `no_owner`: see part 3.
- `peer_silent`: a peer's heartbeat is correctly signed by the key pinned for it but older than 30 minutes.
- `peer_unverifiable`: no heartbeat can be proven to come from that peer: no pinned key, a heartbeat that cannot be read or does not verify, one for another host or context, or one dated in the future. Unverifiable is never health.
- `unattended_work`: an open card on a configured desk has ready steps, a step left in progress with nothing ready behind it (started and not finished), or a Next step on a step-less card (a wrapped paragraph counts), and no held claim for exactly that desk and card was verified. It says only that no verified active claim was found; it is not proof nobody is working on it and not permission to take it over.
- `ready_work_open`: the card's newest ending said `no_ready_work` and the card has ready work now. A `waiting` or `blocked` ending is not a ready-list claim, so it never produces this kind; the card is `unattended_work` unless a held claim covers it. The card was read when the keeper ran, so whether the work was ready at the ending is unverified (`timing_unverified`). An ending alone never suppresses unfinished ready work.
- `card_unverified`: a card could not be judged (unreadable, bad or never-closed frontmatter, over 64 KiB, unreadable steps table). It is never counted as no work.
- `input_unavailable`, `input_partial`, `inputs_unconfigured`: a configured desk root could not be listed, only part of it could be read, or `desks` is not set in `keepers.json`. Missing input is never an empty desk.
- `ambiguous_scope`, `unknown_card`: an ending or claim names `track/slug` that matches several configured desks, or none. No verdict is attributed to every candidate desk, and ownership stays unverified. A claim whose state cannot be established never counts as held. Cards are identified by the root they were read from, so two roots or aliases with the same desk name are ambiguous and a `desk/track/slug` claim credits none of them. A `track/slug` id is credited only when it is unique and every configured root was fully read; otherwise ownership stays unverified. The newest ending decides after every spelling of a card's id is joined.
- `own_heartbeat_unpublished`: this host's heartbeat is unsigned (no identity) or did not reach the shared repo, so its peer cannot see it.

`keepers.json` in the drains state folder names this host and its peers: `{ "host": "laptop", "repo": "<a clone of a repo both hosts can push to>", "context": "<optional name for this deployment>", "peers": [{ "host": "mini", "publicKey": "<the mini's public key>" }], "desks": ["<absolute path of a Desk root this host keeps>"] }`. `desks` is optional: it lists the Desk roots (and their `desks/<alias>/` desks) whose cards the keeper reads, with a 64 KiB bounded read, to find unfinished ready work. Cards and the ledger are host-local, so a peer host's jobs stay unverified until #2046; fixtures prove the logic, not a live host. Run the command every 10 minutes with whatever the host has (launchd `StartInterval`, Task Scheduler, cron) on two hosts that are always on, each naming the other. The laptop sleeps, so it is not a keeper. Each keeper signs its heartbeat with an Ed25519 key that `run.mjs keepers identity` creates once in `<drains state>/keeper-identity/` (folder 700, key 600, never in Git or in any output) and prints only the public key and fingerprint; repeating it keeps the key and a key with unsafe permissions or a bad format fails explicitly. A peer pins that public key as `publicKey`, and every keeper in one deployment shares the same configured `context` (the signature covers it, so a heartbeat signed for another deployment is `peer_unverifiable` even from the right host and key), and no key is trusted on first sight. The agent or service owner who runs each keeper provisions the pins over a channel already trusted between the hosts; that adds no new trust and is not an operator copy-and-paste chore. A deployment still running unsigned heartbeats shows `peer_unverifiable` until it runs this code and is pinned. A config naming one host or one key twice, a peer that is this host, or a peer pinned to this host's own key is refused. A run is idempotent: it reports the same findings until someone acts, and delivering them to the lead or the owner is the wake runner's job, as for `stalled poll`.

| How an agent could game it | What stops it |
|---|---|
| Look busy | Busy is not an input; findings come from the ledger and leases alone (test: a running session hides nothing) |
| Renew a wait again and again | Three in a row on the same thing is a finding even while unexpired |
| Replace an expired wait with a later ending | Only a later `done`, `blocked` or `no ready work` clears it, each with its own checks from parts 1 and 2 |
| Stop the keeper or fake a peer's heartbeat | A heartbeat counts only when it verifies under the public key pinned for that peer, names that peer and carries a signed time, so another writer to the shared remote, a copy from another host and a replay (it keeps its signed age) all fail or age into `peer_silent`/`peer_unverifiable`. Each keeper publishes its heartbeat as a one-file commit on `refs/heartbeats/<host>` of the shared remote and reads the other's from there, so no host needs inbound ssh and a Dev Box can join as a third (a peer with an `ssh` alias is still read over ssh); a missing, unverifiable or future heartbeat is `peer_unverifiable` and a stale verified one `peer_silent` |
| Delete its own ledger file | Not caught by one host; the ledger is outside the agent's tools, and a missing ledger leaves leases (GitHub pushes) and the peer's view to catch the card |

The keeper only lists findings and wakes no session. A runner that delivers findings by waking sessions must wake them one at a time and bound the sessions a machine runs at once, as the `work-orchestration` skill requires.

## 5. Waits on systems we own

A wait whose `on` names CI, checks, a workflow, the merge queue, auto-merge, a release, publishing, a pipeline, a runner or the keeper, and whose expiry passed or that was renewed three times in a row, shows as `fix_system` instead of `wait_expired` or `wait_renewed`. Its job is to fix that system, then clear the wait with a `done` ending that names the fix. Waits on people or outside systems keep their own kinds.

| How an agent could game it | What stops it |
|---|---|
| Name the wait vaguely ("it") so it is not seen as an owned system | It is still a `wait_expired` finding at expiry, so only the label changes, not whether someone looks (test) |
| Renew a wait on the merge queue forever | Three in a row is a `fix_system` finding even while unexpired (test) |
| Clear the finding by ending with `no ready work` | A `fix_system` job is ready work; the keeper keeps listing it until a `done` with shipped evidence replaces the wait |
