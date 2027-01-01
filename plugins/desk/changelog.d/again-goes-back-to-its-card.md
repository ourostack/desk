**Asking for something again ends on its own card.** `task_create` makes the card as before, and its answer now also shows the closest cards on the desks you can read, open, finished or archived, and the other open cards of the same track. When one of them was already meant for it, one `task_update` with `into_task` folds the new card into that one. A desk that can't be read in time is named and never holds the call up.

When a card on that desk has the very same title and already says everything the call says, in whatever order or layout, no second card is made: that card gets the date it was asked for again, and comes back if it was finished or archived, with what was delivered still delivered. The same title with anything new in it, such as next month's stock count, gets a card of its own, with the earlier one shown first. A name another card already has no longer stops the call: the new card gets the next free name, such as `quiet-boiler-2`, and the answer says so.

`into_task` now takes live work along. The card it goes into comes back if it was finished or archived, and gets the new card's words and date; `step` puts back the part that failed. Before, a finished card stayed closed and an archived one was refused. It works in one call from a worktree too.

A delivered step sent back on a returned card also stays open: its old merged pull request no longer marks it delivered again.

Either way, the card's next step starts with a sentence saying when it was asked for again and to see why it isn't done or what didn't hold. The ask's steps go only on a card that has none; otherwise the answer names them, with the call that adds one. Anything else that can't go on the older card, such as a `requester`, is named in the answer too.
