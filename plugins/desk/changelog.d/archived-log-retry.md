If another session commits `log.md` in the archive while a task moves, repeating `task_archive` can now finish the staged move. Each file already committed there must match the original path, content and Git mode. The recovery command also checks again when an unrelated commit lands during its work.

The archive link scan skips `_worktrees/`. The reply counts missed links and files in `links.not_rewritten_count` and shows up to five examples in `links.not_rewritten` so the archive status and recovery steps stay visible.
