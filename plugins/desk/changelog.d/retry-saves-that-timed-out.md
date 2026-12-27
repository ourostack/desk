A save or log entry that a busy machine cut off is now tried again until it lands (#3731). Before, it stayed on disk uncommitted, and the whole checkout stopped updating as soon as another machine changed the same card or log. On 27 December that left a desk 79 commits behind.

- **Desk tries again by itself.** Its background process finishes exactly the change the save meant to commit, with up to five minutes for a commit. If something else has changed those files since, it leaves them alone.
- **Catching up commits Desk's own waiting log entries first**, then joins them with the ones on the remote.
- **You can see what's waiting.** The failed save says what it holds up, and `desk_status` names each file and since when.

A checkout on a branch that publishes straight to `main` still tries again only with the next save or sync, because a repeat there could open a second pull request.
