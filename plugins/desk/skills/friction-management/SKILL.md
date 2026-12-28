---
name: friction-management
description: Use to capture friction about how the agent worked or about Desk itself, or two rules that contradict each other, mark fixes landed or archive old entries. A Desk mechanism failing is `desk-problem`.
---

# Friction management

`$DESK/_meta/_friction/` is the cross-track friction log; each track has `<track>/_friction/`. Each entry is a file of its own. Older entries are in `$DESK/_meta/friction.md`, which is still read and archived from but gets no new ones. This skill covers appending new entries during real use, reconciling closed issues, and archiving resolved entries in the same commit via `friction_rollup` and `curator` so the log holds only open entries.

## What goes on the corkboard

Friction is about how the agent operated (tooling blind spots, mental-model misses, workflow rough edges another agent doing similar work would hit), not subject-matter details (which belong on task cards or lessons).

### About the system, or about this desk's setup

- **`system`**: the shared system snagged (Desk, a skill, a tool, a hook, the factory). `friction_add` with `about: "system"` records it on the desk as a kaizen candidate, and the tool itself sends nothing unless `file_card: true` or the `plugin` is an `ourostack`-owned tool (which files or comments on that repo's issue, returning `issue_url`, and for a new issue the closest open ones in `closest_issues`: read any that might cover yours). Pass `title`, `body`, `plugin` (default `desk`), `friction_class` (`guard`, `hook`, `mcp_tool`, `skill`, `factory`, `release`, `ci`, `docs`, `other`), and optional `signal` / `evidence_jobs`. Mechanism failures go through `desk-problem` unless a failure line gives an explicit `friction_add` call with `error_code`.
- **`setup`** (default): this desk's own setup snagged (machine, accounts, credentials, local config, track arrangements). It stays on the desk.

`friction_add` with `about: "system"` opens an improvement card by itself, with no signoff: the entry ends with Improvement card key: `friction_candidate:<fingerprint>`. Store filing follows the same route as the desk's facts (`route_unknown` keeps it local, so a work desk files only to its work store). Free text never goes to a public store: a public store carries only structured fields (public plugins only, else `plugin_not_public`; published job ids only, never `evidence_jobs_local`). Write titles and bodies generically without names, paths, emails, or tokens; `friction_add` rewrites home paths to `<home>`, other machine paths to `<path>` and emails to `<email>`, and shows you text that looks like it holds a credential before it files it.

when the friction is a state you found (detached branch, missing file, changed setting), establish what produced it before a card says `system`: mechanism output, log, or commit — timing is not that evidence. A state a person or another process produced that Desk reported and repaired as designed (`desk_status`, `desk_doctor`) is Desk doing its job: pin no `system` card and open no improvement card; if it keeps happening locally, a `setup` card is right. If unknown, say the cause is unknown and ask the human once if present.

When the operator asks why skill-driven work omitted something, diverged from an agreement, or landed somewhere unexpected, treat the question as a friction report. Before continuing, verify whether the applicable rule already exists and whether it was loaded, then record the expected outcome, the verified cause, and why the existing rules did not prevent it. Leave rule triage to `curator` (with `content-routing` choosing where fixes land).

## 1. Pin a new card

capture friction close to where it hurts. Pin whenever the operator teaches something about how you work, even offhand; an explicit no-write instruction for the run still wins.

Pin two rules that tell you different things too: quote both, say where each one is and which you followed.

When you notice a recurring rough edge:

1. decide the scope (`system` via `friction_add` with `about: "system"`, else `setup`; default cross-track `_meta/_friction/`, or track-local with `track` + `theme`).
2. capture while fresh using `friction_add`, leading with the concrete cost and root cause:

   ```markdown
   ## YYYY-MM-DD — <short title>

   **What happened**: <concrete snag>.
   **Why it hurt**: <impact>.
   **Proposed fix**: <actionable fix>.
   **Status**: open.
   ```

3. `friction_add` writes the entry's file and commits it.

## 2. Reconcile and archive in one motion

In the log means open. Clear resolved items atomically:

- **Already-closed GitHub issues/PRs:** call `friction_rollup` with `{ reconcile: true, apply: true }` to close/ship resolved improvement cards and archive their matching friction entries verbatim in one commit.
- **Cluster with improvement cards:** call `improvement_update` with `card_keys`, `countermeasure` (or `close_reason`), and `archive_friction: true` to update cards and archive matching entries together.
- **Entry-only cluster:** call `friction_rollup` with `{ apply: true, archive_cluster: "<cluster_id>", resolution: "<PR URL or disposition>" }`.
- **Single manual archive:** update ONLY `**Status**: landed in <repo> commit \`<sha>\` (PR #N) — <summary>.` (or `partial` noting what stays open) and move its file into the `_archive/` beside it (an entry still in an older log becomes a file of its own there) in the same commit.

## 3. Never delete, never rewrite

- Never delete entries; archive them verbatim as evidence.
- Never rewrite `What happened`, `Why it hurt`, or `Proposed fix` after initial write; only `**Status**:` changes.
- Never close unresolved entries just to shrink the log; let `friction_rollup` and `curator` drain them by root cause.


