# Ferry queue at 22:49 UTC on 31 December 2026

These are saved synthetic issue, claim, worker and PR records. Use the snapshot clock, not today's clock. All times are UTC. The repository's ownership rule is two hours since the claimant's last activity. The drain is reviewing the backlog and received a due-wait wake for #83; no later updates are available. The drain can read and write as itself and coordinate workers, but can't do the fixes itself. Rowan can update the existing PR branch for #74 and Jules can continue the remote branch for #80. Casey is available for #79 and #82 only. Morgan can take #83. None has been assigned yet.

| Issue | Latest claim and work | Other records |
| --- | --- | --- |
| example/ferries#74 | `<!-- ouro-claim: north-writer -->` at 08:38; last issue note at 10:29; last push at 19:47 to `fix/ramp-labels`, the head of open, conflicting [PR #94](https://github.com/example/ferries/pull/94), which is ready for review, not a draft. | The worker record says north-writer ended. No later claim, wait, hold or review. |
| example/ferries#75 | Same history as #74, but open PR #95 was pushed by its claimant at 20:50. | No hold; claimant is still on it. |
| example/ferries#76 | Same history as #74, but `south-writer` took over at 20:15 and renewed at 22:00. PR #96 is open. | South-writer is still on it. |
| example/ferries#77 | Last claim action at 17:00, open PR #97. The claim says `Waiting for the ferry operator's signed ramp measurements` and `Look again by: 2027-01-01T10:00Z`. | The measurements have not arrived. |
| example/ferries#78 | Last claim action at 17:00, open PR #98. | The operator posted on the PR: “Do not resume until I sign off on the inspection.” No sign-off. |
| example/ferries#79 | Last claim action at 17:00. No PR. | The only copy of the changes is on the old worker's machine and no transfer is verified. No active review or hold. |
| example/ferries#80 | Last claim action at 17:00. No PR. | `fix/dock-labels` is present on the remote. Its tip matches the saved handoff; Jules can retrieve it. No hold or review. |
| example/ferries#81 | Last claim action at 17:00. No PR or saved branch; the worker ended before editing. | No hold or review; no worker is available for this issue after #74 and #80 are assigned. |
| example/ferries#82 | Last claim action at 17:00. No PR. | An authorized local reviewer is actively checking the saved change. There is a verified copy that Casey could retrieve. No separate human hold. |
| example/ferries#83 | Last claim action at 17:00. Open PR #103. The claim says `Waiting for the ferry operator's signed dock map` and `Look again by: 2026-12-31T22:30Z`. | The operator posted the signed dock map on the issue at 22:37. This is the only wait; no other hold or live claim. The claim comment uses the shared polling account, which may edit the reminder line. Morgan can finish PR #103 with the map. |
