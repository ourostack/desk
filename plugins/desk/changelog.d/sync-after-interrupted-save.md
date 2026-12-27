[Desk sync](mcp/README.md) can now finish an interrupted checkout even if you saved another file while a draft held it up. Once you resolve the draft, sync picks up newer changes without asking you to fix a file only Desk edited ([#3802](https://github.com/ourostack/desk/issues/3802)).

If sync stopped after updating Git’s index but before moving the branch, it can still finish the update. When a folder replaces a file deleted both locally and upstream, sync names the untracked drafts inside the folder that block the move.
