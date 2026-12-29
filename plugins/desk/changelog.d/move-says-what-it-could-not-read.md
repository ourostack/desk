A `task_move` or track rename that has moved the folder now says so when a file or folder somewhere in the desk can't be read, instead of failing with a raw `EACCES`. `not_checked` names each one once, and the reply still lists the mentions it found and the records it updated. A record it can't write is named in `citations_not_repointed`. Before, calling again answered that the task did not exist.

In a desk without Git, running a stopped `task_archive` again now names the task's links that led out of the desk, which from the archive folder may open a different file, so you can check them.
