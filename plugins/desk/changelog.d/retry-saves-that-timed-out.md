A save or log entry that a busy machine cut off is now tried again for as long as its files stay as they were saved (#3731). Before, it stayed on disk uncommitted, and the whole checkout stopped updating as soon as another machine changed the same card or log. On 27 December that left a desk 79 commits behind.

- **Desk tries again by itself.** Its background process finishes exactly the change the save meant to commit, with up to five minutes for a commit. If one of its files is edited on disk since, that save waits, with its other files, until you save again. A deletion waits until the files saved with it have landed, so half a move never goes out.
- **Catching up commits Desk's own waiting log entries first**, then joins them with the ones on the remote.
- **You can see what's waiting.** The failed save says what it holds up, and `desk_status` names each file and since when.

On a branch or linked worktree that publishes through a pull request, Desk doesn't try a cut-off save again by itself, because a commit made later would stay on that branch. The failed save's own steps finish it. A log entry there is tried again only with the next entry or sync, because a repeat could open a second pull request.
