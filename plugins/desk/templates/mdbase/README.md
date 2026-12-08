# Desk mdbase schema pack and Obsidian Bases view

Copy these files into the root of any Desk repository to open your desk directly in Obsidian (with Bases) or any `mdbase` v0.3.0 / `specgit` client without duplicating task state:

- `mdbase.yaml`: `mdbase` v0.3.0 collection declaration with Desk's per-field concurrent merge strategies (`union` for `artifacts`, `bridge_sessions`, and `operating_files`; `max` for `updated` and `schema_version`; `min` for `created` and `adopted_at`; `conflict` for `status`, `title`, and single-valued fields).
- `_types/task.md`: type schema matching Desk `task.md` cards (`skills/task-card-format/SKILL.md`).
- `_types/track.md`: type schema matching Desk `track.md` cards (`skills/track-card-format/SKILL.md`).
- `desk-board.base`: ready-to-use Obsidian Bases view grouping active tasks by `status`, sortable by `track` and `updated`, plus track-grouped and full-history table views.
