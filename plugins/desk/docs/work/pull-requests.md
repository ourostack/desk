# When a pull request needs somebody

A pull request that was closed without merging ends its wait too, and `ready` says so, because somebody has to find what replaced it.

A step `in review` waits until its pull request is merged or stops: a conflict, a failed check, an open review comment, or nothing set to merge it.

A wait for that pull request ends the same way when it's the card's or issue's own: on its branch, one GitHub links to the issue, or the only one that a step `in review` names outside its `Waits for` sentences.

With auto-merge on, only a required check can stop it by failing.
