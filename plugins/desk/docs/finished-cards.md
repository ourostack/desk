# Finished cards are archived, not deleted

A desk is a Git repository, so deleting a finished card and recovering it from history looks simpler than moving it into `_archive/`. It isn't, because Desk keeps reading and writing finished cards:

- **Sign-off comes after the archive.** A done card is usually archived before the person answers the delivery. `task_signoff` finds it there and can reopen it ([`task-signoff.js`](../mcp/src/tools/task-signoff.js)).
- **Cleanup notes land on archived cards** ([`task-archived-resource.js`](../mcp/src/tools/task-archived-resource.js)).
- **Recall covers finished work.** `desk_recall` searches archived documents by default.
- **Flow metrics read every card**, live and archived ([`factory/boot-check.js`](../mcp/src/factory/boot-check.js)).
- **A solo desk is recognized by `_meta/` and `_archive/`** ([`util/paths.js`](../mcp/src/util/paths.js)). A desk without `_archive/` would look unbound to older Desk versions on other machines.

Git history is read-only, so it can't take the writes. Each read would need its own way of walking history. A `git mv` stores no second copy of a file, and a fresh clone holds the whole history either way, so deleting would not make a clone smaller.

What made desks big was media. In one desk, 3.4 GB of the 4.6 GB under `_archive/` was png, mp4 and jpg evidence, against 34 MB of Markdown. Desk now keeps screenshots and recordings in `evidence/` folders out of Git ([`util/desk-ignores.js`](../mcp/src/util/desk-ignores.js)). To keep archived files out of `rg` and Grep results, add `_archive/` to the desk's `.ignore` file. Desk's own search ignores that file and still finds them.
