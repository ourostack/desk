**Desk takes the name, scope or answer you give and says what would work better, instead of refusing it.**

- **Names:** a task or track name that is long, copied from a prompt, a catch-all or a person's name is used, and `name_note` says what would be easier to find. A name that looks like it holds a secret is shown once before it is written, and the same call again keeps it. Only a name that can't be a folder is refused.
- **Scopes:** a track is created without a scope or with a long one, and `scope_note` says how to fix it.
- **Moves and renames:** other updates can go in the same call. Merging a live task into a finished one goes ahead, and `merge_note` says no active task carries the work.
- **Sending a delivery back:** a refusal without its reasons is recorded, and calling `task_signoff` again with a reason fills it in.
- **Cards:** an incomplete `intake_proposal`, a `blocker` field and a `local_only` Desk can't confirm no longer stop the update. The reply says what was saved and what wasn't.
