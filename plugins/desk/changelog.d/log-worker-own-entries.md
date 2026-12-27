Desk's background writer now publishes only the log entries Desk wrote (#3644). It used to commit every changed task log whole, so an unfinished draft that someone else had in any `log.md` could reach the remote a few seconds after an unrelated `task_update`, even when `task_archive` had just refused that log. Their text now stays in the file, uncommitted, and anything they staged stays staged.

If you write in a log by hand, nothing commits it for you any more. Save it with `desk_save`. When a `task_update` only adds an entry to a log that holds such text, the reply says so in `uncommitted_text`.

A chat still running an earlier Desk marks its entries in a way this version understands, so this version still commits them. In those chats, text written directly under one of Desk's entries can still go out with it until the server picks up this release.

On a checkout that's on another branch, saving a `log.md` or `track.md` with `desk_save` now also keeps text you had committed there but not published. Before, such text could disappear from both the file and the default branch.

Text removed on the default branch also stays removed after a branch was squash-merged. Before, the next save from that branch could put it back.
