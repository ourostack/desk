# Desk mdbase schema pack and Obsidian Bases view

Copy these files into the root of any Desk repository to open your desk directly in Obsidian (with Bases) or any `mdbase` v0.3.0 / `specgit` client without duplicating task state:

- `mdbase.yaml`: `mdbase` v0.3.0 collection declaration with Desk's per-field concurrent merge strategies (`union` for `artifacts`, `bridge_sessions`, and `operating_files`; `max` for `updated` and `schema_version`; `min` for `created` and `adopted_at`; `conflict` for `status`, `title`, and single-valued fields).
- `_types/task.md`: type schema matching Desk `task.md` cards (`skills/task-card-format/SKILL.md`).
- `_types/track.md`: type schema matching Desk `track.md` cards (`skills/track-card-format/SKILL.md`).
- `desk-board.base`: ready-to-use Obsidian Bases view grouping active tasks by `status`, sortable by `track` and `updated`, plus track-grouped and full-history table views.

## Read a task in Obsidian

In **Settings → Appearance → CSS snippets**, open the snippets folder, copy [`desk-properties.css`](desk-properties.css) there, reload the list and turn on **desk-properties**. This is a per-vault display setting. Don't replace an existing `.obsidian` folder.

Obsidian's Properties editor shows nested records as orange JSON. The snippet labels `flow` as task history and `signoff` as the delivery decision on task cards. Switch to Source mode to read the full records. Don't convert them to text or delete them: Desk uses them when the task changes status. Turning off the snippet restores the original display without changing any notes.
