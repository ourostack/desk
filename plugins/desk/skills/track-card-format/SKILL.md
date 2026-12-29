---
name: track-card-format
description: Schema for a track's `track.md`, including the `scope:` line that routes work to it. Use when creating, reading or updating a track, or deciding whether work belongs in one.
---

# Track card format

`track.md` is the label on the drawer. it sits at the root of a track directory and **is a working dashboard, not just metadata** — the first thing a resuming operator reads. make it useful.

## Frontmatter schema

```yaml
---
schema_version: 1
title: "<track title>"
scope: "<what belongs>; not <what doesn't>"
status: active | closed

# Optional files and folders used to operate this track
operating_files:
  - README.md
  - policy.md
  - state/

# Link to predecessor track (if this track succeeds a closed one)
predecessor:
  slug: <predecessor-track-slug>
  title: "..."
  status: closed

# Provenance (if track was adopted from an existing planning bundle)
adopted_from:
  source_path: /path/to/source
  source_sha: <commit if applicable>
  adopted_at: 2026-01-15T14:30:00Z
  adopted_by: <operator alias>

# Pointer to the canonical cross-repo plan
planning: ./_planning/planning.md
---
```

consumer agents extending this with their own work-tracker schema (e.g. enterprise overlays with Feature / Epic hierarchies) add their own frontmatter block — typically the overlay ships a `<overlay>:card-fields` skill defining the tracker-specific shape (e.g. `tracker:` and `tracker_defaults:` keys).

## Scope line

`scope:` is one line, at most 240 characters, in the form `<what belongs>; not <what doesn't>`, for example `scope: "Billing service invoicing and payment retries; not the storefront checkout UI"`. The scope line is how new work is routed: `start-task` reads every active track's scope line and files work in a track only when the scope clearly fits, and otherwise creates a new track. Write it so a reader who has never seen the track can decide in seconds whether a piece of work belongs there; the `not` half names the neighbour work most likely to be misfiled.

`track_update` sets or changes it (`frontmatter.scope`). Both tools write what you give and answer with `scope_note` when it is missing, over-long or had line breaks, which Desk joins into one line. Tracks created before the scope line existed stay readable; `desk_doctor` reports each one as `track_missing_scope`, and the agent adds the line when it tidies (`interaction-style` section 2).

A track name follows the same rules as a task name (see `start-task`), and in addition a track is never named after a person and never a catch-all such as `misc`, `general` or `inbox`. The tools take such a name and say in `name_note` what would be easier to find. A track is created together with its first task; a track with no live tasks is archived (`archive-workflow`).

## Operating files

Use `track_update` with `frontmatter: { operating_files: ["README.md", "policy.md", "state/"] }` for files or folders that operate the track itself. `desk_doctor` does not report those entries as loose. Names match immediate children exactly, not nested paths or globs; a trailing `/` limits the entry to a folder. Undeclared entries are still checked, and a declared folder containing `task.md` still gets the ordinary task checks. An invalid list produces `track_operating_files_invalid` and applies no exemptions. An empty list removes all exemptions.

## Schema versioning

`schema_version: 1` declares the current track-card schema. same semantics as task.md: files missing the field are treated as `schema_version: 0` and continue to parse cleanly (v1 is a strict superset of v0); new tracks always write `schema_version: 1`; bump only on genuinely breaking changes.

## Body sections (recommended template)

```markdown
## Context

Optional: background a reader needs that the one-line `scope:` cannot hold.

## Tasks

| Slug | State | Repos | Tracker link | Doing doc |
|------|-------|-------|--------------|-----------|
| `api-validation-layer` | drafting | OrderService (local), OrderUI (local) | <link to work-tracker item, if any> | `api-validation-layer/OrderService/...-doing-validation.md` |

## Ordering

1. `api-validation-layer` Phase 1 must ship before UI can adopt the new contract.

## Adoption summary (if adopted)

- **Source**: planning bundle at `<path>` (see frontmatter `adopted_from`)
- **Inherited from predecessor track**: <summary of what was preserved vs reparented>
- **New work items under this track**: <summary>
- **Planning docs preserved**: see `_planning/` (current) and `_planning/_history/` (superseded)
```

When a task's status changes, `task_update` finds its row by `Slug` and changes only the `State` cell. It leaves tables without both headings alone. Keep the other columns short: a status change never refreshes them.

If `track.md` isn't valid UTF-8, `task_update` saves the task and leaves the row alone. Follow `track_row_note` to correct the row. A direct edit to a non-UTF-8 card leaves it unchanged. Open it in its original encoding, save it as UTF-8 and retry the edit.

consumer agents may add a "Work-tracker structure" body section (e.g. an enterprise Feature/Requirement/Task hierarchy) — that belongs in the consumer's extension skill, not here.

keep the body concise. when a resuming operator slides the drawer open, they should know what's in flight and what's next in under 30 seconds.
