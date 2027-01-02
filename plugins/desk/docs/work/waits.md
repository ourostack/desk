# What a card waits for

A card with status `processing` or `validating` is ready when one of its open steps, or its next step when it has no steps or all of them are settled, can be done now.

To make it wait, end the step's evidence or the next step with one of these:

- `Waits for owner/repo#12 to merge`, `to close`, or `to be released in v2-*`

- `Waits for https://github.com/owner/repo/actions/runs/34` ends when the run finishes. If GitHub cancelled it, Desk follows the next run of the same workflow, event and branch, repeating through cancellations. A cancellation with no such run ends the wait.

- `Waits for 2027-01-05`

- several of them joined by `and`, which ends when all of them are over

- `Waits for owner/repo#12. Look again by: 2027-01-05T10:00Z`, which ends with whichever comes first

- `Look again by: 2027-01-05T10:00Z`

A note in brackets may follow each wait: `Waits for owner/repo#12 to merge (the API) and 2027-01-05 (the shop opens)`. Put conditions, times and next actions outside the brackets: a note that may hold one, or that names another issue, link or date, makes the wait unreadable.

A link to a pull request comment, discussion thread or review is a citation. It doesn't change the step's state or give an agent that pull request to work on. To track delivery, link to the pull request itself, its files or its commits. An explicit `Waits for` still counts.

A draft waits for the steps it depends on, unless one of them waits for that draft or a `Look again by:` has passed. Another pull request on the same step can still need work.
