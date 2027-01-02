# Issues that wait

An issue waits while it's labelled `blocked`, or `waiting` until the `Look again by:` in its text or comments.

Without one, a line of its own there counts, such as `Waits for owner/repo#12 to merge`, and the newest comes first. A newer line like that also replaces an older `Waits for` together with its `Look again by:`, and a `Look again by:` that had passed when the line was written.

When Desk can read neither, it waits until the label is gone.

A stopped pull request without an issue waits the same way while it's labelled `waiting`, but only for something Desk can read.
