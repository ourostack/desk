# crew

The **multi-person shared-workspace** layer on top of the `desk` substrate. Where `desk` is a single
operator's workspace, `crew` is what turns one git repo into a shared workspace for N teammates:

- **read-across / write-own** -- every teammate reads the whole repo (all `desks/<alias>/` + `_shared/`),
  but writes only their own `desks/<alias>/` subtree, so concurrent work merges cleanly.
- **the attribution taxonomy** -- facts (team-neutral, in `_shared/landscape/`) vs perspectives (one
  person's view, in their desk, attributed) vs decisions (what the team actually agreed, in
  `_shared/decisions/`). Never present one person's view as the team's.
- **the conflict-safe write protocol** -- direct push to your own desk; a shared path goes through a
  pull-latest -> branch -> PR -> merge-on-green serialization (green on the checks `main`'s `.desk/publication.json` names; no human review gate; the PR is a concurrency
  primitive).
- **team lessons** -- a correction that holds for the whole team goes, attributed and sourced, into the root `AGENTS.md` of the repository the team works in, which Desk's session start, Copilot CLI and Codex load (Claude Code through `CLAUDE.md`), so nobody teaches it twice; a personal one goes into that person's `desks/<alias>/AGENTS.md`. `lesson_add` routes each one and writes a team lesson through a pull request it merges.
- **teammate notes** -- `note` puts a dated, attributed note in a teammate's `desks/<alias>/_inbox/` through a pull request it merges; their session start lists it until they acknowledge it with `note` and `ack`.
- **perspective queries** -- answer "what would `<person>` think about X", "what's `<person>` working
  on", "what's actually agreed vs just a fact", read from the right home and attributed honestly.
- **crew onboarding** -- clone a shared workspace through an overlay-supplied identity, resolve the
  committed identity-to-alias mapping, seed a new member from the complete repo template, and bind writes
  to that member's desk.
- **start a crew** -- give a new or existing repository the workspace layout without deleting or moving
  anything, as a dual-repo workspace (the team's plugin in a separate tooling repository) or a monorepo
  (the plugin in its own `plugins/`). Desk's `crew.js` script does each step.
- **your Crew workspace is your home repo** -- teammates start everyday agent sessions from the Crew
  workspace rather than inside a target code repository, so the team's `AGENTS.md`, personal
  `desks/<alias>/AGENTS.md`, skills, and shared context load automatically while the agent visits code
  repositories in isolated worktrees. When a session opens inside a code repository instead, Desk adds
  one gentle startup note pointing back to the registered home desk.

Vendor-neutral. Layers on top of `desk`. A corporate overlay supplies
the identity skin (how a teammate's writes authenticate); this plugin is the substrate-neutral core.

## Skills

- `shared-desk-conventions` -- the layout, the taxonomy, the write protocol, what "saved" means (merged on the remote `main`), answering "what does `<person>` think", "what are they working on", "is it agreed" and "who is X" (the roster), team lessons, notes and shared meetings (`_shared/meetings/`, checked with `crew.js meetings check`).
- `shared-initiative` -- discover, reuse, create, adopt, contribute to and query shared efforts under `_shared/tracks/`; `crew.js initiative new|adopt|check` lays each out as `<slug>/README.md`.
- `join-crew` -- vendor-neutral onboarding; an overlay supplies identity, transport, and private tooling.
- `start-crew` -- start a workspace in a new or existing repository, monorepo or dual-repo.

Notes between teammates are the `note` tool; its description carries the guidance.
