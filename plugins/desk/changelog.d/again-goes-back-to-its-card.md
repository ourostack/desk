**Asking for something again ends on its own card.** `task_create` makes the card as before, and its answer now also shows the closest cards on the desks you can read, open, finished or archived, and the other open cards of the same track. When one of them was already meant for it, one `task_update` with `into_task` folds the new card into that one. A desk that can't be read in time is named and never holds the call up.

When a card with the very same title is still open on that desk, the ask goes on it in that one call: its words and date in the log, and any step the card lacks. A name another card already has no longer stops the call: the new card gets the next free name, such as `quiet-boiler-2`, and the answer says so.

`into_task` now takes live work along. The card it goes into comes back if it was finished or archived, and gets the new card's words, date and steps; `step` puts back the part that failed. Before, a finished card stayed closed and an archived one was refused. It works in one call from a worktree too.

A delivered step sent back on a returned card also stays open: its old merged pull request no longer marks it delivered again.

What can't go on the older card, such as a `requester` or a step it already has, is named in the answer.
