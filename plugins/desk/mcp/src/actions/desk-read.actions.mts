import { defineAction, field } from "../lib/ouro-actions/ouro-actions.mts";

const SCOPE = field.enum({
  label: "Scope",
  description: "Which documents to search: live work, archived work, or both.",
  values: ["active", "archived", "all"],
  optional: true,
});

const DESKS = field.oneOf({
  label: "Desks",
  description: "Search this desk and every available registered desk by default. Pass \"current\" or a list of desk names from desk_status to narrow the search.",
  combinator: "anyOf",
  optional: true,
  protocolOnly: true,
  options: [
    field.enum({ label: "This desk", description: "Only this session's desk.", values: ["current"] }),
    field.list({ label: "Desk names", description: "Only these desks.", of: field.string({ label: "Desk", description: "A registered name." }) }),
  ],
});

const oneOrMany = (label: string, description: string) => field.oneOf({
  label,
  description,
  combinator: "anyOf",
  optional: true,
  options: [
    field.string({ label, description }),
    field.list({ label, description, of: field.string({ label, description }) }),
  ],
});

export const deskSearch = defineAction({
  id: "desk_search",
  consent: "read",
  label: "Search the desk",
  description: "Find documents on the desk by their exact words.",
  agent: "Use to find a task by its exact slug, search for exact words across registered desks or see what changed. Cite desk, path and source when shown. Filters: track, status, kind, since, until. `scope`: 'active' (default), 'archived' or 'all'. With no `query`, or `newest: true`, list newest first (`scope` then defaults to 'all'). Read a hit with `desks: [hit.desk]` and `path: hit.path`. When both copies exist, `fetched` holds the origin/main copy.",
  input: {
    query: field.string({ label: "Query", description: "The search query. Omit it to list documents by update time.", optional: true }),
    path: field.string({ label: "Path", description: "Read this file in full with its last change. Only a local copy has a `hash` for desk_save's `expected_hash`.", optional: true }),
    newest: field.boolean({ label: "Newest first", description: "Pass true to order by update time, newest first, instead of by match.", optional: true }),
    limit: field.integer({ label: "Limit", description: "Maximum number of results.", optional: true, min: 1 }),
    scope: SCOPE,
    desks: DESKS,
    filters: field.group({
      label: "Filters",
      description: "Filters, as a JSON object (not a string).",
      optional: true,
      protocolOnly: true,
      fields: {
        track: oneOrMany("Track", "Track name or names."),
        status: oneOrMany("Status", "Task status or statuses."),
        kind: oneOrMany("Kind", "Document kind or kinds."),
        since: field.string({ label: "Since", description: "Only documents updated at or after this time (ISO 8601).", optional: true }),
        until: field.string({ label: "Until", description: "Only documents updated at or before this time (ISO 8601).", optional: true }),
      },
    }),
  },
  output: {},
});

export const deskRecall = defineAction({
  id: "desk_recall",
  consent: "read",
  label: "Recall",
  description: "Recall what the desk says about a topic.",
  agent: "Use to recall what the operator said about a topic across registered desks. Cite desk, path and source when shown. Read the full file with desk_search using `desks: [hit.desk]` and `path: hit.path`. Matches exact words and, when available, meaning. `scope`: 'active', 'archived' or 'all' (default).",
  input: {
    topic: field.string({ label: "Topic", description: "What to recall." }),
    limit: field.integer({ label: "Limit", description: "Maximum number of results.", optional: true, min: 1 }),
    scope: SCOPE,
    desks: DESKS,
  },
  output: {},
});

export const deskSkill = defineAction({
  id: "desk_skill",
  consent: "read",
  label: "Read a skill",
  description: "Read one of Desk's skills, or list them.",
  agent: "Use when your client cannot load Desk's skills itself (claude.ai, ChatGPT): read one of Desk's skills, the working procedures its instructions point to. With no `name`, lists every skill with its description; with `name`, returns that skill's text to follow. Read-only and needs no desk.",
  input: {
    name: field.string({ label: "Skill", description: "The skill to read, such as task-lifecycle; omit it to list every skill.", optional: true }),
  },
  output: {},
});

export const deskReady = defineAction({
  id: "desk_ready",
  consent: "read",
  label: "Ready queue",
  description: "List active tasks ranked by readiness.",
  agent: "Use when choosing what to work on next: returns active tasks in order: those with an open item under `## Asked for` first, then those that unblock others, have ready steps or are moving. Skips blocked, waiting and paused tasks (`include_paused: true` adds paused) and those that wait for a date still ahead. Read-only.",
  input: {
    track: field.string({ label: "Track", description: "Optional track folder name to filter the queue.", optional: true }),
    limit: field.integer({ label: "Limit", description: "Maximum number of tasks to return (1-100, default 20).", optional: true, min: 1 }),
    includePaused: field.boolean({ label: "Include paused", description: "Pass true to include paused tasks and each recorded `pause_reason`.", optional: true, wire: "include_paused" }),
  },
  output: {},
});

export const deskContext = defineAction({
  id: "desk_context",
  consent: "read",
  label: "Task context bundle",
  description: "Bundle one task's context inside a token budget.",
  agent: "Use before starting or resuming a task when you want one bounded read: returns `task.md`, parent `track.md` scope, tail of `log.md`, matching shelved lessons from `LESSONS.md`, artifact/evidence paths, and the card's file revision (`hash`, `mtime_ms`) for conflict-safe updates, all capped to `token_budget` (default 4000 tokens). Read-only.",
  input: {
    track: field.string({ label: "Track", description: "The track folder the task lives in." }),
    slug: field.string({ label: "Slug", description: "The task folder name." }),
    tokenBudget: field.integer({ label: "Token budget", description: "Approximate token ceiling for the bundle (200-32000, default 4000).", optional: true, min: 200, wire: "token_budget" }),
  },
  output: {},
});
