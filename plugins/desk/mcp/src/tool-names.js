// Single source of truth for the MCP tools desk-mcp exposes.
//
// Imported by both server.js (registers them) and the tests (asserts the
// list is canonical). Kept in a no-deps file so tests can import without
// the @modelcontextprotocol/sdk dep being installed.

import { ACTION_TOOLS } from "./actions/served.js"

export const TOOL_NAMES = [
  // Runtime CRUD (Unit 3)
  "task_create",
  "task_update",
  "task_archive",
  "task_focus",
  "task_signoff",
  "track_create",
  "track_update",
  "friction_add",
  "friction_rollup",
  "lesson_add",
  "desk_save",
  // Teammate notes (Crew)
  "note",
  // Search & context
  "desk_search",
  "desk_recall",
  "desk_ready",
  "desk_context",
  // Health/status
  "desk_status",
  "desk_doctor",
  // Skills, for a client that cannot load them as plugin skills
  "desk_skill",
  // Improvement cards
  "improvement_open",
  "improvement_next",
  "improvement_update",
]

const HAND_WRITTEN_DESCRIPTIONS = {
  task_create:
    "Use when new work needs its own card: create a task card at <track>/<slug>/task.md. `slug` is best as an outcome name: 1-6 lowercase kebab-case words, at most 48 characters; the answer says when another would be easier to find. Starting paused, give `pause_reason`.",
  task_update:
    "Use when an existing task card changes; a direct edit skips the commit and checks. Merge `frontmatter`, record progress with `note` and `next_step`, fix a wrong fact with `correct`, put rulings and evidence pointers in `log`, or change `step`, `resource` or a section. List tools that need this path in `frontmatter.live_readers`, so archiving names them. Give `paused` its `pause_reason` and `done` its `evidence`. On `archive_due` the owning main agent calls task_archive. To move or rename, pass `to_track`, `to_slug`, `unarchive` or `into_task`, with or without other changes.",
  task_archive:
    "Use when a task is finished or cancelled (moves <track>/<slug>/ to <track>/_archive/<slug>/), or pass `file` to archive one superseded sibling file into <track>/<slug>/_archive/<file>. Before tidying an untouched card, read its earlier go and unfinished steps: desk_context here; for `desk`, desk_search its task.md and log.md with `desks: [name]`. For an unfinished task give `evidence`, or `outcome: \"cancelled\"` if it was dropped. If the card lists `live_readers`, the answer names them and how to undo; in a batch, skip such cards. On archive_pending follow next_action. Repeating is safe.",
  task_signoff:
    "Record the operator's answer to a delivered task: accepted or refused. Call it only after the operator has answered, in a turn after the one that delivered the work. A refusal puts the task back to processing; give it `reason` (theirs) and `return_reason` (your own reading) when you know them, or add them later. Desk records any call as the operator's answer without checking which agent made it, so it is the main agent's tool: a subagent has not heard the answer.",
  track_create:
    "Use when new work needs its own track: create a track at <slug>/track.md. `slug` is best as an outcome name (1-6 lowercase kebab-case words, at most 48 characters). `scope` is how agents tell what goes here: one line, at most 240 characters, \"<what belongs>; not <what doesn't>\". On a Git desk it stages and commits the new track.md; a commit failure keeps the written file and is reported in a `commit` field.",
  track_update:
    "Merge frontmatter or append to the body of an existing track.md. `frontmatter.scope` is kept as one line. On a Git desk it stages and commits the track.md when that file held no unstaged changes before the write; if it did (another session's edit, say), the write lands unstaged and uncommitted and the reply has no `commit` field; a commit failure keeps the written file and is reported in a `commit` field. To rename the track, pass `rename_to`, with or without other changes; the input schema has the rest.",
  friction_add:
    "Use when something got in your way and should be recorded: write a friction entry, a file of its own in _meta/_friction/, or in <track>/_friction/ when `track` is given. `about` is \"setup\" (default, kept on the desk) or \"system\" (Desk, its skills or the factory); system friction needs a one-line `title` and opens an improvement card. Read `improvement` in the result: opened, duplicate or reopened means the card exists. `error_code` reports a Desk failure with its evidence (friction-management has the rest).",
  lesson_add:
    "Record a correction where something loads it; read `in_effect` and `message` before you call it kept. Does this apply to every agent? Open a pull request in desk, ouroboros or the tool's repo and keep only a pointer in your notes; use \"desk\" if you can't. `scope` \"personal\" shelves a one-line rule in LESSONS.md beside this person's AGENTS.md; \"desk\" is for how Desk's tools or a plugin's skills behave: name its `owner`; it opens an improvement card, which only parks it (the reply says what's next); \"team\" adds a line to a shared repository's AGENTS.md through a pull request: it needs `source`.",
  note:
    "In a Crew shared workspace, leave another member a dated note that their session start lists until they acknowledge it (`to`, `subject`, `body`), or acknowledge one a teammate left you (`ack`). `body` is your own explanation in your own voice: what someone else thinks goes in as your understanding of it, not quoted in their words. Everyone in the workspace can read it, so put nothing private in it. A note is left only when the reply says `merged`.",
  desk_save:
    "After you write a file with Write or Edit (a planning doc, a spec, a report), call this with its path to commit it. `paths` are relative to the desk root, inside this session's write prefix (desks/<alias>/ in a shared workspace). Stages and commits exactly `paths` with `message`. For a task card use the task tools; one saved here is committed as written, with a `card_note`. `tidy: true` commits a desk tidy or its undo. A client with no filesystem passes `files` ({ path, content } text) with or instead of `paths`.",
  improvement_open:
    "Use when a case needs an improvement card: open one on the desk, find it already open, or reopen a closed one. `source` and `id` name the case (the card key is <source>:<id>). Desk builds every title.",
  improvement_update:
    "Use when you ship, release or close a card, with its `key` and the `claim_id` improvement_next gave you: ship it (`countermeasure` is the pull request URL, or a line saying what fixed it, which closes the card as `fixed_without_pr`; `state` \"shipped\" or omitted), release it (`state` \"open\") or close it (`state` \"closed_unverified\" with `close_reason`). Pass `card_keys` to ship or close a whole cluster in one commit, and `archive_friction: true` to archive matching friction entries together.",
}

export const TOOL_DESCRIPTIONS = Object.freeze({
  ...HAND_WRITTEN_DESCRIPTIONS,
  ...Object.fromEntries(Object.entries(ACTION_TOOLS).map(([name, tool]) => [name, tool.description])),
})

const READ_ONLY = new Set(["desk_search", "desk_recall", "desk_status", "desk_skill"])
// Tools that can remove or overwrite what was there: archive relocates a task and desk_save replaces files.
const DESTRUCTIVE = new Set(["task_archive", "desk_save"])
// Tools that carry what the caller gives them beyond the desk's own repository: friction_add can file a GitHub issue,
// lesson_add and note can open a pull request, and an improvement card's fields are copied to its GitHub issue.
// Syncing the desk with its own remote, or reading GitHub to check a card's evidence, doesn't count.
const OPEN_WORLD = new Set(["friction_add", "lesson_add", "note", "improvement_open", "improvement_update"])

// The MCP annotations every tools/list serves, by tool name; the Ouro AX census reads read-only evidence here too
// (ax/walkers/mcp.mts). A tool declared in actions/ serves its generated annotations, so the declaration is the one
// truth; the lists above cover only tools without one. desk_doctor is not read-only even though a read-only session
// may call it: its repairs change state.
export const TOOL_ANNOTATIONS = Object.freeze(Object.fromEntries(TOOL_NAMES.map((name) => [
  name,
  ACTION_TOOLS[name]?.annotations ?? Object.freeze({
    readOnlyHint: READ_ONLY.has(name), destructiveHint: DESTRUCTIVE.has(name), openWorldHint: OPEN_WORLD.has(name),
  }),
])))
