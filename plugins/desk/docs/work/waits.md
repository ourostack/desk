# What a card waits for

A card with status `processing` or `validating` is ready when one of its open steps, or its next step when it has no steps or all of them are settled, can be done now.

Write `Waits for` as a sentence of its own anywhere in the step's evidence or the next step. For example, `Built. Waits for owner/repo#12 to merge. Test the release.` leaves #12 for somebody else. A mention like `Row 21 waits for group 18` sets no wait.

Desk reads:

- `Waits for owner/repo#12 to merge`, `to close`, or `to be released in v2-*`

- `Waits for https://github.com/owner/repo/actions/runs/34` ends when the run finishes. If GitHub cancelled it, Desk follows the next run of the same workflow, event and branch, repeating through cancellations. A cancellation with no such run ends the wait.

- `Waits for 2027-01-05`

- several waits, in separate sentences or joined by `and` or a comma, end when all are over. You can repeat `Waits for` after the join.

- `Waits for owner/repo#12. Look again by: 2027-01-05T10:00Z`, which ends with whichever comes first

- `Look again by: 2027-01-05T10:00Z`

Put `Look again by:` at the end. It sets a deadline for all the waits.

A note in brackets may follow each wait: `Waits for owner/repo#12 to merge (the API) and 2027-01-05 (the shop opens)`. Put conditions, times and next actions outside the brackets: a note that may hold one, or that names another issue, link or date, makes the wait unreadable.

For a `blocked` step, put the wait in `reason`. When a step already has a reason, `task_update` keeps separate `evidence` as history, not as a new wait.

A link to a pull request comment, discussion thread or review is a citation. It doesn't change the step's state or give an agent that pull request to work on. To track delivery, link to the pull request itself, its files or its commits. An explicit `Waits for` still counts.

A draft waits for the steps it depends on, unless one of them waits for that draft or a `Look again by:` has passed. Another pull request on the same step can still need work.
