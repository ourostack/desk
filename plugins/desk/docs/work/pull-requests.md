# When a pull request needs somebody

A pull request that was closed without merging ends its wait too, and `ready` says so, because somebody has to find what replaced it.

A step `in review` waits until its pull request is merged or stops: a conflict, a failed check, an open review comment, or nothing set to merge it.

A wait for that pull request ends the same way when it's the card's or issue's own: on its branch, one GitHub links to the issue, or the only one that a step `in review` names outside its `Waits for` sentences.

With auto-merge on, only a required check can stop it by failing.

Mentioning a pull request in the next step or in a step that isn't `in review` leaves it in line for an agent if it stops. A card keeps pull requests on its own branch and those it has `in review`, even while paused. If a review names several pull requests, one it explicitly waits for is a prerequisite and stays in line. To wait without taking a pull request, use `Waits for owner/repo#12 to merge` without naming it as review evidence too.
