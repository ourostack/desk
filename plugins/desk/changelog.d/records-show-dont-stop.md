**Desk no longer refuses to archive, save or record something because of how it looks.** The change goes ahead, and the reply says what to check and what to do about it.

- **Archiving:** a folder that live tools still read is archived. The reply names the readers and gives the call that brings the folder back. Given both evidence and a cancelled outcome, `task_archive` archives the task as cancelled and says so.
- **Task cards:** `desk_save` and a tidy save a card you edited, and `card_note` points to `task_update`. Another session's uncommitted text in the card, staged or not, is never written over.
- **Improvement cards:** you can ship a fix for a card another session claimed, or one no session claimed, and name a fix that isn't a pull request. The reply says who held the card, and what a second fix or close reason replaced. A second pull request starts its own checks.
- **Friction:** a cluster is archived with open improvement cards or no resolution, and the reply says which cards are left.
- **Notes and lessons:** a long note, a note to yourself, or a lesson with a loose source, owner or size is kept. The reply says who may not read it, and why.
- **Hosted Desk:** `desk_skill` returns the text of a skill that needs a shell, and says to leave those steps out.
- **Worktrees:** a card change on a branch that has your own commits, or is behind the default branch, is added to its pull request. Your uncommitted files don't stop it and never go into it. If a change stopped before pushing and another went up since, the reply gives the call that saves the first.
- **Newer progress on main:** from a branch that is behind, a card no longer replaces what another session published. Nothing is sent, your text stays in the file, and the reply gives the commands that take the newer version in.
