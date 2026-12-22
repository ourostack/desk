Sessions that change the same improvement card, friction log, lesson file or `agency.toml` at once no longer wait for each other. Each change is made from the file as it is and swapped in only if nobody changed it meanwhile, so `lock_busy` and "another session is writing" are gone. A write is reported as done only once it is in the file.

Lessons and notes recorded at the same moment are all committed: a commit no longer puts an older copy of a file over a newer one, and it waits a moment when Git is busy.

A push worker that can't read when a save was made says so, because its branch may then be published twice. A rebuilt commit keeps the person saving as its author and committer. Desk looks again when GitHub is slow to list a pull request that another worker opened, and reports a lock file a crashed Git left behind.
