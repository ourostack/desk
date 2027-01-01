**Asking for something again ends on its own card.** `task_create` makes the card as before, and its answer now also shows the closest cards on the desks you can read, open, finished or archived, and the other open cards of the same track. When one of them was already meant for it, one `task_update` with `into_task` folds the new card into that one. A desk that can't be read in time is named and never holds the call up.

Words never decide it: a card with the same title is shown first, and the new card is still made. Only a call sent twice, with the same name, title and body as an open card, makes no second one. A name another card already has no longer stops the call: the new card gets the next free name, such as `quiet-boiler-2`, and the answer says so.

`into_task` now takes live work along. The card it goes into comes back if it was finished or archived, and gets the new card's words and date; `step` puts back the part that failed. Before, a finished card stayed closed and an archived one was refused. It works in one call from a worktree too.

A delivered step sent back on a returned card also stays open: its old merged pull request no longer marks it delivered again.

After a fold, the older card's next step starts with a sentence saying when it was asked for again and to see why it isn't done or what didn't hold. The ask's steps go only on a card that has none; otherwise the answer names them, with the call that adds one. Anything else that can't go on the older card, such as a `requester`, is named in the answer too.
