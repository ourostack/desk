---
name: curator
description: "Use in an authorized maintenance task, scheduled drain, or when desk_status signals friction_backlog.drain_due to run friction_rollup, claim clusters via improvement_next, and ship cohesive fixes. Not because a helper failed during ordinary work."
---

# Curator

Curator runs the **clustered rollup and autonomous drain** workflow within this task's authorized scope (a scheduled maintenance loop via `schedules.json` / `drains schedule`, a coordinator seeing `desk_status.friction_backlog.drain_due`, or an operator request). An agent on an ordinary task leaves the cards alone and starts its own lane for what got in its way (`using-desk` "Own the stack"). Respect existing repair owners; worker remains the agent.

## The improvement-card routine

Establish that tooling maintenance is in this task's authorized scope before taking work; no repeat approval is needed once that scope exists. Call `friction_rollup` first to reconcile closed GitHub issues and rank root-cause clusters, then call `improvement_next` (optionally with `cluster_id` and, in an authorized unattended session on an opted-in desk via `_meta/friction-drain.json` `{ "autonomous_drain": true }` or `DESK_AUTONOMOUS_DRAIN=1`, `autonomous: true`). A claim notes who took a card and when; it blocks nobody and never expires. When the reply has `taken_before`, look for that session's pull request or live work first and leave the card to it if it is still going. Never work around a refusal (`none_open`, `noninteractive`) by hunting card files.

**Authority:** decide and fix under the desk's own rules. Ask a human only for a true gate: money on a human's payment method, a passkey, password or MFA code only a human holds, or an irreversible destructive action. Record every ruling in the countermeasure pull request; the card links to it.

1. **andon first.** An open `andon:<store>#<n>` issue means a release regressed a tracked measure and comes before any other cluster. Fix or revert the change; the store's build closes the issue on recovery. For a false alarm or accepted trade-off, label the issue `andon-dismissed` with a one-line reason and close the card with `improvement_update` as `wont_fix`.
2. **Read the cluster and card.** A card holds only key, source, evidence pointers, `signal`, and state; for `friction_candidate` cards, read the linked friction entries (`Improvement card key: ...`). `_meta/improvement-triage/` routes (`agent_ready`, `investigate`, `human_decision`) are prior advice only, never claims or wider gates.
3. **Fix the root cause in one PR per owning repository.** Ship the countermeasure through the normal pull request flow with tests (and `desk:using-superpowers-with-desk`). Merge where the repository allows; where the repository enforces human approval, request it with the exact reviewed head and status, then resume. When changing the factory itself, invoke `factory-work` first: lean is the starting point, every factory design and plan carries a "lean reading" section, and its review questions go in every reviewer brief.
4. **Ship or close the entire cluster in one atomic commit.** Call `improvement_update` with the lead `key`, `claim_id`, `card_keys` (all cards in the cluster), `countermeasure` (the ONE PR URL), and `archive_friction: true` so the cards become `shipped` and matching friction entries archive together. Do not set versions or close shipped cards by hand. If you cannot finish, release with `state: "open"`. If the fix isn't a GitHub pull request, pass a line saying what it is as `countermeasure`: the card closes as `fixed_without_pr`. To close without a fix, use `state: "closed_unverified"` with `close_reason` (`wont_fix`, `duplicate`, `not_reproducible`, or `reconciled`).
5. **Verification belongs to the loop.** Store verdict, source recovery, 7-day quiet Desk problems, or `closed_unverified` after 14 thin checks close cards automatically. On `not-confirmed` (the measure moved clearly the wrong way), the card reopens — revert or re-plan in a new PR. Never close a card because the data is thin.

`friction_add` with `about: "system"` and `file_card: true` also files the store's kaizen issue immediately (structured fields only in a public store; an unrouted desk keeps the card and never files to a public store).

## The friction backlog pass

System friction no longer waits for signoff: `friction_add` opens its own card, and `friction_rollup` reconciles closed GitHub issues and groups remaining friction by root cause so drains run autonomously when thresholds trip (`drain_due: true`: cluster `count >= 3`, total open `>= 8`, or age `>= 72h`) or when the operator asks.

For each open cluster or entry, choose one of four dispositions in order:

1. **encode-as-check** — fix it in the repository it is about, in the first form that works: remove the cause in code, then a type, then a lint or CI check whose error names the fix (with a baseline, so only new hits fail, when the pattern is already common), then a test. Prose is only for judgment calls no check can make. Once a check enforces a prose rule, delete that rule in the same pull request.
2. **encode-in-skill** — update or add `plugins/<plugin>/skills/<name>/SKILL.md` using `content-routing` to pick the plugin and surface.
3. **encode-in-repo-knowledge** — repo-specific rules go under `plugins/<plugin>/repo-knowledge/<repo>/*.md` for `repo-handling`.
4. **no-op** — structurally impossible to encode in the plugin (such as a harness-specific local hook). Record a one-line rationale on `Status:` and keep it open.

### Triage the governing rule before encoding

Before choosing any encode disposition, find the rule that should already have covered the cluster. If it exists, the defect is loading, placement, enforcement, or missing regression evidence; fix that instead of writing the rule twice.

If existing rules conflict, consolidate them under one owner. If instruction volume buried the rule, cut or simplify before adding prose. Group repeated cards by root cause and fix the governing defect instead of accumulating exceptions.

No deferrals: "not enough data yet", "wait and see", and "revisit next session" are deferrals dressed up as no-ops; reject them and either encode or record a concrete no-op rationale.

### Encoding a human gate

Treat a friction-reported human-intervention gate as scaffolding: name the gate and why it exists. If it only prevents agent mistakes, encode the rule and remove the gate; turn safety gates into an automated self-check that escalates only on named escalation conditions. Keep a gate only when it is a genuine human gate from `using-desk`.

## Process

1. **Reconcile closed issues first.** Call `friction_rollup` with `{ reconcile: true, apply: true }` to close/ship local cards whose GitHub issues/PRs are already closed/merged and archive their friction entries in one commit.
2. **Drain ready clusters.** For each cluster in `ready_clusters` (andon first, then largest `count`, then oldest):
   - **With open cards (`card_keys.length > 0`):** claim via `improvement_next` (`cluster_id`, plus `autonomous: true` when unattended on an opted-in desk), read every entry in the cluster end-to-end, ship ONE root-cause PR per owning repository, and call `improvement_update` with `card_keys`, `countermeasure`, and `archive_friction: true`.
   - **Entry-only (`card_keys.length === 0`):** fix or decide disposition, then archive via `friction_rollup` with `{ apply: true, archive_cluster: "<cluster_id>", resolution: "<PR URL or one-line disposition>" }`.
3. **Report a concise digest.** Summarize reconciled items, shipped/closed clusters with PR URLs, and any true human gate requiring operator action (never ask for signoff on routine autonomous drains).

## Engine-agnostic constraint

Plugin content must work across harnesses. Never ship harness MCP tool wrapper names (use underlying REST APIs), subagent-spawn primitives (worker internalizes skills), or harness-specific config paths like `.claude/settings.json` (except as a plugin-side no-op pointing the operator to personal settings after shipping the skill-level check).


