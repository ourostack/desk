Joining a Crew workspace now says you haven't joined yet when your desk's pull request merged but this computer's copy couldn't be updated. It said `joined`, although your row was still missing from the roster, so an agent could finish the setup without it. The answer now names what to put right first and what to run again to add the row.

Running join again also recognises your desk in a repository that merges or rebases its pull requests. Before, it said nobody had recorded whose desk it was and asked you to choose another alias.

When a download from GitHub fails after a merge, start and join no longer assume it was the network. They point to what Git said, and ask for the same command again instead of an update by hand, because Desk checks for files of yours in the way and `git pull` replaces an ignored one without a word.

When start or join stops before it has sent anything to GitHub, it now says just that. Before, running it again after your change had merged could answer that the change wasn't in effect. A file of yours in the way is now asked to be moved out of the workspace, because renaming it there could end in advice to commit it.

Desk's switch back to its own branch also stops if that branch moves while Desk checks which of your ignored files it would replace. Before, a file that arrived in that moment could still replace one.
