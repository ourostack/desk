# When a stopped pull request ends a wait early

Once an issue's own pull request, set to merge by itself, has a conflict or failed a required check, a wait for that pull request or for a run of its newest commit is over, even while the run's other jobs go on.

A wait in which Desk can read only a time ends early too when that pull request has a conflict, or when its required check failed after the comment with the time was last changed.

A pull request the merge queue dropped counts as set to merge until its next commit, unless it's a draft, because GitHub turns auto-merge off when it leaves the queue.

A check that failed in the queue counts too, even when the pull request's own checks are green.
