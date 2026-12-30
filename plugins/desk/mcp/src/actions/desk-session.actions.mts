import { defineAction, field } from "../lib/ouro-actions/ouro-actions.mts";

export const deskStatus = defineAction({
  id: "desk_status",
  consent: "read",
  label: "Desk status",
  description: "Check that Desk is ready for this session.",
  agent: "Session-start health check for the resolved desk root. The compact answer has `state` (ready, degraded, admitting or setup_required), `degraded` (why), `fix` (what to do in this session), `search`, `notes`, where the desk is and `machine_desks` (every desk registered on this machine, with path, owner and remote). Retries admission when Desk is not ready. `detail: true` returns the full payload. A hosted Desk (claude.ai, ChatGPT) also returns its instructions, unless `has_instructions: true`; follow them and read the skills they name with desk_skill.",
  input: {
    detail: field.boolean({ label: "Full payload", description: "Pass true for the full payload (tens of KB). Omit it for the compact answer.", optional: true }),
    desk: field.string({ label: "Other desk", description: "Name, repo or owner of another desk on this machine (for example personal): the answer's `machine_desk` has its local path, or says what to do when it is not here. Never clone a registered desk.", optional: true }),
    hasInstructions: field.boolean({ label: "Has instructions", description: "Hosted Desk only: pass true when an earlier desk_status answer in this conversation already gave you Desk's instructions.", optional: true, wire: "has_instructions" }),
  },
  output: {},
});

export const deskDoctor = defineAction({
  id: "desk_doctor",
  consent: "write",
  label: "Desk doctor",
  description: "Check Desk's runtime, and repair or reindex it when asked.",
  agent: "Use when Desk misbehaves or its runtime needs checking: report whether Desk MCP started in healthy runtime mode or its startup failure and remediation. `format: \"preview\"` returns only the local package/process snapshot. `repair` runs a named repair (`switch_state_branch` or `repair_card_frontmatter`). `reindex: true` re-reads the desk into search. `factory_consent` records the operator's factory contribution answer. `hold_pushes: true` keeps this session's Desk saves on this machine, for when the person says to push, publish or send nothing.",
  input: {
    format: field.enum({ label: "Format", description: "preview returns only the local package/process snapshot.", values: ["full", "preview"], optional: true }),
    repair: field.enum({ label: "Repair", description: "A named repair to run: `switch_state_branch` switches back to the state branch when safe; `repair_card_frontmatter` safely deduplicates repeated frontmatter keys in your own task cards.", values: ["switch_state_branch", "repair_card_frontmatter"], optional: true }),
    reindex: field.boolean({ label: "Reindex", description: "Pass true to re-read the desk into this session's search engine and wait until exact-word search is current.", optional: true }),
    factoryConsent: field.enum({ label: "Factory consent", description: "The operator's answer to the factory contribution question; Desk resolves the store and, for yes, the GitHub account.", values: ["yes", "no"], optional: true, wire: "factory_consent" }),
    holdPushes: field.boolean({ label: "Hold pushes", description: "true commits this session's Desk saves without pushing them; false ends that and pushes what waited, or says what it can't push.", optional: true, wire: "hold_pushes" }),
  },
  output: {},
});

export const improvementNext = defineAction({
  id: "improvement_next",
  consent: "write",
  label: "Next improvement",
  description: "Take the next improvement card to work on.",
  agent: "Use when you take on improvement work: take the next improvement card, the open card that waited longest, or the lead card of a cluster (`cluster_id`) from `friction_rollup`. Returns the card with `claim_id` and the authority statement; `taken_before` names who took it earlier and has not finished. In an authorized unattended maintenance session (opted-in desk or `DESK_AUTONOMOUS_DRAIN=1`), pass `autonomous: true`. A refusal comes back as `status` (none_open, too_many_cards, machine_key_unavailable or noninteractive) with a one-line `meaning`. Optional `session` is the session's UUID.",
  input: {
    session: field.string({ label: "Session", description: "The session's UUID, when known.", optional: true }),
    autonomous: field.boolean({ label: "Autonomous", description: "Pass true in an authorized unattended maintenance session on an opted-in desk.", optional: true }),
    clusterId: field.string({ label: "Cluster ID", description: "Optional cluster_id from friction_rollup to claim that cluster's oldest open card and block duplicate drains on the same cluster.", optional: true, wire: "cluster_id" }),
  },
  output: {},
});

export const frictionRollup = defineAction({
  id: "friction_rollup",
  consent: "write",
  label: "Roll up friction",
  description: "Cluster open friction by root cause and optionally reconcile closed GitHub issues.",
  agent: "Use to audit or drain the friction backlog: scans open friction logs and open improvement cards, clusters them by root cause, and reports `drain_due` with ranked `ready_clusters`. Pass `reconcile: true` to check linked GitHub issues and PRs in one batched GraphQL query per repo; add `apply: true` to close or ship resolved cards and archive their entries in one commit, or pass `apply: true` with `archive_cluster` and `resolution` to archive one cluster's entries.",
  input: {
    reconcile: field.boolean({ label: "Reconcile GitHub", description: "Check linked GitHub issues and PRs using one batched GraphQL query per repo (default false).", optional: true }),
    apply: field.boolean({ label: "Apply changes", description: "Apply reconciliation (close/ship resolved cards and archive resolved entries) or archive one cluster's entries in one commit.", optional: true }),
    archiveCluster: field.string({ label: "Archive cluster", description: "With apply: true, archive all entries in this cluster_id. Its open improvement cards stay open, and the reply names them.", optional: true, wire: "archive_cluster" }),
    resolution: field.string({ label: "Resolution", description: "With archive_cluster and apply: true, the PR URL or one-line disposition written to each archived entry's Status line.", optional: true }),
    minClusterSize: field.integer({ label: "Min cluster size", description: "Cluster item count threshold for drain_due (default 3).", optional: true, min: 1, wire: "min_cluster_size" }),
    maxOpenItems: field.integer({ label: "Max open items", description: "Total open items threshold for drain_due (default 8).", optional: true, min: 1, wire: "max_open_items" }),
    maxAgeHours: field.integer({ label: "Max age hours", description: "Oldest open item age in hours threshold for drain_due (default 72).", optional: true, min: 1, wire: "max_age_hours" }),
    limit: field.integer({ label: "Cluster limit", description: "Maximum number of clusters to return (1-200, default 50).", optional: true, min: 1 }),
  },
  output: {},
});

export const taskFocus = defineAction({
  id: "task_focus",
  consent: "read",
  label: "Task focus",
  description: "Declare the task this session is working on.",
  agent: "Use when declaring the task this session is working on, or recording a structured `turn_end` closure for the focused card so operator replies need no machine Ending line. Pass `track` and `slug` of an existing card (live or archived), `turn_end` (using the focused card or with `track` and `slug`), or `clear: true` alone for a side conversation. Only the main agent calls it. Writes nothing to disk.",
  input: {
    track: field.string({ label: "Track", description: "The track folder of the task you are working on; give it with `slug`.", optional: true }),
    slug: field.string({ label: "Slug", description: "The task folder name; give it with `track`.", optional: true }),
    clear: field.boolean({ label: "Clear", description: "Pass true, alone, to declare no task: for a side conversation that belongs to none.", optional: true }),
    displayLabel: field.string({ label: "Display label", description: "Optional short description of the focused task, at most 72 characters; never paths, URLs, emails or credentials. Unsafe labels are ignored.", optional: true, wire: "display_label" }),
    turnEnd: field.group({
      label: "Turn end",
      description: "Before ending a waiting turn, record on, expires (next UTC check) and blocks here. The stop hook saves this session's wait for cleanup; it does not schedule a check. When the wait is over, end it with clear: true, or with done or no_ready_work here. Also accepts done, blocked or no_ready_work.",
      optional: true,
      protocolOnly: true,
      wire: "turn_end",
      fields: {
        kind: field.enum({ label: "Kind", description: "Turn ending kind: done, waiting, blocked, or no_ready_work.", values: ["done", "waiting", "blocked", "no_ready_work"] }),
        shipped: field.string({ label: "Shipped", description: "For done: PR or CI run URL or commit sha this session produced.", optional: true }),
        fixes: field.string({ label: "Fixes", description: "For done when resolving an owned-system wait: the waited `on` name this pull request fixes.", optional: true }),
        on: field.string({ label: "On", description: "For waiting (named event) or blocked (verified person from this desk or host).", optional: true }),
        condition: field.string({ label: "Condition", description: "For waiting (optional): canonical GitHub PR, Actions run/job, or issue URL observed by a tool in this session.", optional: true }),
        wake: field.string({ label: "Wake", description: "For waiting (optional): automation id returned by save_session_automation or get_session_automation. Needed only to verify a scheduled wake, not to record the wait.", optional: true }),
        expires: field.string({ label: "Expires", description: "For waiting: next check as an ISO 8601 timestamp with timezone, in the future and within 7 days. The stop hook records it in UTC; reaching it does not clear the wait.", optional: true }),
        blocks: field.string({ label: "Blocks", description: "For waiting: what cannot move until the event.", optional: true }),
        resume: field.string({ label: "Resume", description: "For blocked: exact step that restarts the work.", optional: true }),
        checked: field.string({ label: "Checked", description: "For no_ready_work: where you looked for ready work.", optional: true }),
      },
    }),
  },
  output: {},
});
