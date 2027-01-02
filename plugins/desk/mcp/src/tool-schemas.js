// The JSON input schema every Desk MCP tool advertises in tools/list.
//
// A host builds its tool-call arguments from these. An empty schema
// (`{ properties: {}, additionalProperties: true }`) tells the host nothing,
// so Claude Code sent task_update's `frontmatter` as a JSON string and the
// card was corrupted (2026-09-27). Every tool declares its properties and its
// required fields here; __tests__/tool_schemas.test.js fails if a tool in
// TOOL_NAMES has no schema, declares no properties (unless it takes no input
// at all), leaves a property undescribed or lists a required field it does
// not declare.
//
// The tools still validate their own input: the server does not enforce these
// schemas, and a host may not either.
//
// Dependency-free, like tool-names.js: the front door serves these before the
// runtime pack is restored.

import { flag, integer, list, oneOf, schema, text } from "./tool-schema-parts.js"
import { ACTION_TOOLS } from "./actions/served.js"

export const CARD_FRONTMATTER_REPAIR = "repair_card_frontmatter"
export const DOCTOR_REPAIRS = Object.freeze(["switch_state_branch", CARD_FRONTMATTER_REPAIR])

// Tools that take no input at all. Only these may declare no properties.
export const NO_INPUT_TOOLS = Object.freeze([])



const TASK_TARGET = {
  track: text("The track folder the task lives in."),
  slug: text("The task folder name."),
}

const SIBLING_DESK = text("Write the task in another desk registered on this machine instead of this session's desk: its name, repo or absolute folder as desk_status lists it under machine_desks. A desk that is not registered is refused and nothing is written. In a Crew desk the card is written as the member this machine's GitHub sign-in resolves to on that desk's roster; no member means a refusal. The answer carries `desk_root`.")

const DISPLAY_LABEL = text("Optional short description of the focused task, at most 72 characters; never paths, URLs, emails or credentials. Unsafe labels are ignored.")

const CONTENT_HOME = {
  type: "object",
  additionalProperties: false,
  properties: {
    purpose: text("A purpose from the repository's .desk/content-home.json, or `mixed` (then `sections` is required)."),
    lifecycle: { type: "string", enum: ["current", "historical"] },
    product_repository: { type: "string" },
    source_reference: text("Original provenance and restrictions, or unknown."),
    sections: {
      type: "array",
      items: { type: "object", additionalProperties: true },
      description: "For `mixed`: classify every subject's bytes once, in order, with no gaps or overlaps. Each item has `subject` (a task_update field such as `note` or `body_append`, or `files/<index>/content` or `paths/<index>` for desk_save), optional `start` and `end` UTF-8 byte offsets (omit both for the whole subject), and the same `purpose`, `lifecycle`, `product_repository` and `source_reference` as above.",
    },
  },
  required: ["purpose"],
  description: "Required only where the repository publishes .desk/content-home.json: `lifecycle` is current or historical, `product_repository` the owner/repository of current product material. A refusal says what to declare.",
}

const CARD_UPDATE = {
  frontmatter: {
    type: "object",
    additionalProperties: true,
    description: "Fields to merge into the card's frontmatter, as a JSON object (not a string). A `status` must be one of drafting, processing, validating, collaborating, paused, blocked, done, cancelled.",
  },
  body_append: text("Markdown to append to the card body, separated by a blank line."),
}

const TASK_MOVE = {
  handle: text("Only with a move: the task's handle from active_tasks, desk_status `detail: true` or a desk_doctor finding, in place of track and slug; use it for a name shown as <redacted segment>."),
  to_track: text("Move the task to an existing track. Archived tasks stay archived unless you pass unarchive."),
  to_slug: text("Rename the task to this name, an outcome name."),
  unarchive: flag("Restore an archived task and its track row without changing its status. On Git desks, unrelated local files stay in place. If a path conflicts, inspect it or pass an unused to_slug. A conflict blocks the restore even with allow_dirty."),
  into_task: text("Fold this task into the named one, in `to_track` if that is another track; its folder goes under that task's _iterations/ folder and nothing is deleted. Merging live work into a done or cancelled task takes it off the active list, so reopen that task if work is left. This call does that itself: the named task comes back, archived or not, with this one's words and date on it, and its steps when it has none, and `step`, `status`, `next_step` and `return_reason` go to the named task. A `status` of done or cancelled closes this task instead, and only its history goes there."),
  allow_dirty: flag("With a move: move even though the folder has unstaged or untracked changes, which a Git desk otherwise refuses."),
}

const REPOS_REMOVED_REASON = text("One line on why every repo is being removed from the card, such as work that turned out to touch none of them. The card keeps it, and evidence is then judged without those repos.")

const PAUSE_REASON = {
  type: "object",
  description: "Why this pause: goes with `status: paused`. Give one. Without an explicit request or verified blocker, keep working instead; a pause without one goes ahead and the reply says so.",
  minProperties: 1,
  maxProperties: 1,
  additionalProperties: false,
  properties: {
    operator_words: text("Quote the operator's exact request to pause. “Later” or “eventually” alone is not a request."),
    blocker: {
      type: "object",
      description: "Give one piece of evidence you verified. Omit secrets.",
      minProperties: 1,
      maxProperties: 1,
      additionalProperties: false,
      properties: {
        error: text("The observed failure, such as an error code, HTTP failure status, or Error: followed by the actual message."),
        url: text("The HTTP or HTTPS link to the blocker."),
        step: text("The unfinished step you are waiting on, by its ID in this card's Steps table."),
        id: text("The ID you are waiting on, such as BUILD-417 or #42."),
      },
    },
  },
}

const RETURN_REASON = {
  type: "string",
  enum: ["agent_error", "changed_ask", "new_information", "external"],
  description: "Give it when the task goes backwards (out of `done`, or below its furthest stage); without it the return is recorded with no reason, and a later call with only this fills it in. agent_error is your mistake, changed_ask the operator's new ask, new_information something nobody knew, external an outside break.",
}

// Mirrors STEP_STATES in src/desk/steps.js (this file stays free of imports).
const STEP = {
  type: "object",
  properties: {
    id: text("The step's name: short kebab-case, unique on the card, never renamed. An unknown name adds a row."),
    state: { type: "string", enum: ["pending", "in progress", "blocked", "in review", "merged", "delivered", "dropped"], description: "A new step starts pending. Give `reason` with `blocked` and `dropped`. Desk reads `in review`, `merged` and `delivered` itself from a GitHub PR URL or `task:<track>/<slug>` in `evidence`; for a step that shipped without one (a commit pushed to a default branch, a run receipt, an Azure DevOps PR), set `merged` or `delivered` with that proof in `evidence`." },
    depends_on: list("Steps that must be delivered or dropped first; empty for none."),
    repo: text("The repo it's in, best one of the card's repos, or \"—\" for none."),
    evidence: text("The PR URL that backs the step, `task:<track>/<slug>` for a step delegated to its own card, or a line on where it stands."),
    reason: text("Why the step is blocked or dropped. If a person must do it, say what you tried and where that stopped."),
    expect: text("The state you last saw; if the step is in another state, nothing is written."),
    dependents_ok: list("When dropping: dependent steps that are still valid; the others become blocked."),
  },
  required: ["id"],
  additionalProperties: false,
  description: "One row of the card's `## Steps` table.",
}

// Mirrors RESOURCE_FIELDS in src/desk/resources.js.
const RESOURCE = {
  type: "object",
  properties: {
    identity: text("What you created or set aside for later: `worktree:<absolute path>`, `branch:<owner/repo>#<name>` (`<org/project/repo>` for Azure DevOps) or `folder:<machine>:<absolute path>` (`<machine>`: what `hostname` prints on the machine that holds it), which Desk reminds you to clean up, or your own name for anything else. A known identity updates its row."),
    step: text("The step in the card's `## Steps` table that owns it; cleanup is due when that step is delivered or dropped."),
    intended: text("What you intend to do with it, in a few words."),
    evidence: text("Where to find the saved proof, e.g. ./proof.md relative to the task folder. This does not replace delivery evidence."),
    disposition: text("Record `removed-and-absent`, `named transfer`, `retained-with-trigger`, or your own words. If only cleanup must wait, use retained-with-trigger with `review_on` or `trigger_step` and finish the verified task. Desk removes nothing."),
    details: text("Record the owning host's absence check and what happened to evidence, who accepted the transfer, or why it stays and who owns the next check."),
    review_on: text("For retained-with-trigger: look again on this UTC date (YYYY-MM-DD), even after archive. Use a date for triggers outside the card."),
    trigger_step: text("For retained-with-trigger: look again when this card step is delivered or dropped, or on review_on, whichever comes first."),
    checkout_host: text("For a retained worktree confirmed on another machine: its exact hostname. Other machines wait for the scheduled review instead of checking their own paths."),
    migrate: { type: "object", additionalProperties: true, description: "Legacy Resources table recovery with this row write: map owner, writers, intended, evidence and terminal to existing column names (case-insensitive) or null; task-card-format has the rules." },
  },
  required: ["identity"],
  additionalProperties: false,
  description: "One row of the card's `## Resources` table.",
}

const TASK_PROGRESS = {
  note: text("One line of progress, appended as `- <date>: <note>` under `## Progress log`. Say only what happened; finishing is `status: done` with `evidence`."),
  next_step: text("Replaces the card's `**Next step:**` paragraph. If a person must do it, say what you tried and where that stopped. Finished work waits on nobody: move it to done, not to a step that waits for acceptance."),
}

const ASKED = {
  type: "object",
  properties: {
    words: text("What they said, in their own words."),
    who: text("Who asked."),
    at: text("When they said it, such as 2027-01-02T00:48Z. Leave out for now."),
  },
  required: ["words"],
  additionalProperties: false,
  description: "A person asks again for what this card is for, hurries it, or adds something they want. Adds their words and the time as an open item under `## Asked for`, which moves the card up the line; `log` and `note` don't. Pass it also when the card already has the same ask. Leave it out for an answer to a question, a thank-you, or an idea of your own.",
}

const CHILD_SESSION = text("The session id of a child you delegated this work to, written as a `Child session:` line at the top of the `log` entry (pass `log` too), so a drain or coordinator can find who owns the work. Read your own child's id from the host that started it.")
const TASK_LOG = text("A dated entry for the task's `log.md` beside its card, the place for rulings, decisions and where the evidence is. A person's new or repeated ask goes in `asked` too, because the log doesn't move the card up the line. Cheap to repeat: entries written close together share one commit and one push, and a call never waits on a publication still running.")

const CORRECT = {
  type: "array",
  items: {
    type: "object",
    properties: {
      wrong: text("The wrong text, copied exactly from the card's body; it must match once."),
      right: text("What is true, in the same shape. Leave out what you couldn't check. Write the fact itself, such as a port, a place, an owner or a date, even if a command also shows it. Only a longer account of how something works becomes where to look, since a new account goes stale too."),
      checked: text("What you checked, such as `config/api.json at 48e83cd`: the thing itself, never another note or comment that repeats the claim."),
    },
    required: ["wrong", "right", "checked"],
    additionalProperties: false,
  },
  description: "Fix facts you found wrong on the card, unasked, the turn you find them. Desk replaces the text in place, says beside it what you checked and when, and keeps the old text in the log. For words quoted from a person, or their decision, suggest the edit instead.",
}

const REPLACE_SECTION = {
  type: "object",
  properties: {
    heading: text("The section's name without the `## `, such as `Progress log`; a missing section is appended."),
    markdown: text("The section's new text, without its heading. The only way to replace a section."),
  },
  required: ["heading", "markdown"],
  additionalProperties: false,
  description: "Replace the body of one `## ` section; the frontmatter is untouched.",
}

const TASK_DONE_EVIDENCE = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: { type: "string", enum: ["pr", "commit", "ci_run", "non_code", "steps"], description: "What kind of reference this is. `steps` closes a card that has a `## Steps` table and needs no `ref`." },
    ref: text("Not needed for `steps`. A PR URL for pr; a 7-40 character hex commit sha (optionally with repo/branch) or commit URL for commit; the run's https URL for ci_run; an https URL or desk-relative path to the proof for non_code."),
    screenshot: text("For non_code: a screenshot of the primary source, an https URL or a desk-relative path to an existing .png, .jpg, .jpeg, .gif or .webp file in the desk."),
  },
  required: ["kind"],
  description: "What shows the task is finished. Give it when a call moves a task to `done`, archives an unfinished one, or adds what an earlier call was missing. Use `{ kind: \"steps\" }` for a card with `## Steps`, and `pr` or a pushed `commit` for one listing `repos`. The task finishes either way; whatever Desk can't confirm goes on the card and to the person as a gap, and `done_gaps` says how to fill it.",
}

const TASK_ARCHIVE_OUTCOME = {
  type: "string",
  enum: ["cancelled"],
  description: 'Pass "cancelled" to archive a task not already `done` or `cancelled` as abandoned work, with no `evidence`. Omit otherwise.',
}

const REVISION_GUARD = {
  expected_hash: text("Optional optimistic concurrency guard: 7-64 hex character SHA-256 hash of the file you last read; refuses the write with a conflict code if the file changed on disk."),
  expected_mtime: { type: "number", description: "Optional optimistic concurrency guard: expected file modification time in epoch milliseconds (from desk_context); refuses the write with a conflict code if the file changed on disk." },
}

const HAND_WRITTEN_INPUT_SCHEMAS = Object.freeze({
  task_create: schema({ desk: SIBLING_DESK,
    ...TASK_TARGET,
    slug: text("The task folder name, best as an outcome name: 1-6 lowercase kebab-case words, at most 48 characters."),
    title: text("The task title."),
    status: text("Initial status; defaults to drafting. One of drafting, processing, validating, collaborating, paused, blocked, done, cancelled."),
    pause_reason: PAUSE_REASON,
    body: text("Markdown body, without frontmatter."),
    focus: flag("Pass true to also declare this task as the session's focus (as task_focus does), for work that starts now. Main agent only."),
    display_label: DISPLAY_LABEL,
    intake_proposal: {
      type: "object",
      additionalProperties: false,
      properties: {
        outcome: text("The requested outcome and its purpose, reflecting the supplied scope."),
        assumptions: text("Your actual material assumptions and defaults, including runtime, input/data and error behavior for code."),
        recommended_decisions: text("Routine technical defaults you settled, and every remaining human decision together; say plainly when all are settled."),
        completion_checks: text("Concrete completion terms: usable output, usage/documentation and specific behavioral, edge and error verification as applicable."),
      },
      required: ["outcome", "assumptions", "recommended_decisions", "completion_checks"],
      description: "For a new, unapproved focused drafting outcome: your complete first-reply proposal, supplied before the card exists (start-task has the rules). Present all four contents together in normal chat, never ask_user or a form, before any confirmation. Omit for approved, resumed or parked work.",
    },
    category: text("general | reminder | coordination | infrastructure | another category."),
    cadence: text("Recurring cadence, such as 30m."),
    scheduledAt: text("One-time scheduled time (ISO 8601)."),
    requester: text("Who asked for the task."),
    validator: text("Who validates completion."),
    artifacts: list("Outputs the task produced, such as PR URLs or file paths."),
    active_bridge: text("The bridge ID this task records."),
    bridge_sessions: list("Session IDs the bridge coordinates."),
    planning_complete: flag("Skip brainstorming and planning; resume at implementation."),
    adopted_at: text("When the task entered the workspace (ISO 8601)."),
    repos: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          local_path: text("Where it is cloned, as a tilde path; empty when not cloned."),
          mode: { type: "string", enum: ["local", "remote"] },
          url: text("Where to clone it from if the clone is missing; optional."),
        },
        required: ["name"],
        additionalProperties: true,
      },
      description: "The code repositories the task works in (task-card-format has the shape); `mode` is local (cloned) or remote (read through the API).",
    },
    iterations: {
      type: "object",
      properties: {
        active: oneOf([{ type: "string" }, { type: "null" }]),
        history: { type: "array", items: { type: "object", additionalProperties: true } },
      },
      additionalProperties: true,
      description: "The task's iterations: `active` is the running iteration's relative path or null, `history` has one entry per iteration.",
    },
    predecessor: { type: "object", additionalProperties: true, description: "The task this one continues, such as { track, slug }." },
    initiated_by: { type: "string", enum: ["operator", "agent"], description: "Who started the task: the operator asked, or the agent recognized the work." },
    origin_note: text("When the agent started the task: one line on what it noticed."),
    steps: { type: "array", items: STEP, description: "The outcome's steps, in order, written as the card's `## Steps` table. Each needs an `id`; give `repo` and `depends_on` where they apply." },
  }, ["track", "slug", "title"]),
  task_update: schema({ ...TASK_TARGET, status: text("Shorthand for `frontmatter.status`: one of drafting, processing, validating, collaborating, paused, blocked, done, cancelled. For `done`, give `evidence`."), ...CARD_UPDATE, asked: ASKED, ...TASK_PROGRESS, pause_reason: PAUSE_REASON, evidence: TASK_DONE_EVIDENCE, repos_removed_reason: REPOS_REMOVED_REASON, return_reason: RETURN_REASON, step: STEP, resource: RESOURCE, resources: { type: "array", items: RESOURCE, description: "Several `resource` rows in one call, written and committed once, in order after `resource` when both are given; use it for a cleanup of many worktrees or branches. Any bad row refuses the whole call." }, archived_track: flag("With resource updates, copy both archive flags from the cleanup reminder. True selects the archived track, false the current track."), archived_task: flag("With resource updates, true selects the task under the track's _archive folder, false the task directly in that track."), desk: SIBLING_DESK, display_label: DISPLAY_LABEL, correct: CORRECT, replace_section: REPLACE_SECTION, log: TASK_LOG, child_session: CHILD_SESSION, content_home: CONTENT_HOME, ...REVISION_GUARD, ...TASK_MOVE }, []),
  task_archive: schema({
    ...TASK_TARGET,
    file: text("Optional path of a superseded sibling file inside <track>/<slug>/ (for example `old-script-draft.md`) to archive into <track>/<slug>/_archive/<file> while keeping the task active. Omit to archive the whole task."),
    desk: SIBLING_DESK,
    evidence: TASK_DONE_EVIDENCE,
    outcome: TASK_ARCHIVE_OUTCOME,
  }, ["track", "slug"]),
  task_signoff: schema({
    desk: SIBLING_DESK,
    track: text("The track folder of the delivered task."),
    slug: text("The task folder name."),
    outcome: { type: "string", enum: ["accepted", "refused"], description: "The operator's answer; refused sends the task back to processing." },
    // Mirrors REFUSAL_REASONS in src/factory/outcome.js (this file stays free of imports).
    reason: { type: "string", enum: ["not_what_was_asked", "defect", "changed_ask", "incomplete", "other"], description: "For a refusal: the operator's reason, mapped from what they said." },
    return_reason: { ...RETURN_REASON, description: "For a refusal: your own reading of the cause. agent_error is your mistake, changed_ask the operator's new ask, new_information something nobody knew, external an outside break." },
  }, ["track", "slug", "outcome"]),
  track_create: schema({
    slug: text("The track folder name, best as an outcome name: 1-6 lowercase kebab-case words, at most 48 characters."),
    title: text("The track title."),
    scope: text("How agents tell what goes here, best in one line of at most 240 characters: \"<what belongs>; not <what doesn't>\"."),
    status: text("Initial status; defaults to active."),
    body: text("Markdown body, without frontmatter."),
    predecessor: { type: "object", additionalProperties: true, description: "The track this one continues: { slug, title, status }." },
    adopted_from: { type: "object", additionalProperties: true, description: "Where the track was adopted from: { source_path, source_sha, adopted_at, adopted_by }." },
    planning: text("Path to the track's planning document."),
  }, ["slug", "title"]),
  track_update: schema({
    slug: text("The track folder name."),
    handle: text("The track's handle from the boot result's active_tasks, desk_status with detail: true, or a desk_doctor finding, in place of slug; use it for a name shown as <redacted segment>. Only with rename_to."),
    ...CARD_UPDATE,
    rename_to: text("Rename the track to this name, which no track has yet; other changes in the call go to the renamed track. Rewrites `track:` in every task.md under the moved tree, live and archived, stages those cards and commits the moved directory."),
    allow_dirty: flag("With rename_to: rename even though the track has unstaged changes or untracked, non-ignored files, which a Git desk otherwise refuses because another session may be working there."),
  }),
  friction_add: schema({
    track: text("Track for a track-local entry; omit for the cross-cutting log."),
    theme: text("A few words that name the entry's file; defaults to the title, or the body's first line."),
    body: text("The entry body, without surrounding --- separators."),
    about: {
      type: "string",
      enum: ["setup", "system"],
      description: "\"setup\" (default): this desk's own setup, kept on the desk. \"system\": a tool, Desk's own or one owned in ourostack; the answer carries the issue link on that tool's repo.",
    },
    title: text("Required when about is \"system\": the card's title, on one line."),
    plugin: text("For \"system\": the plugin the friction is in; defaults to \"desk\". desk, superpowers, m365crawl, shepherd, housesitter, hackamore and ouroboros file `title` and `body` as an issue on the tool's repo for its drain: put the evidence in `body`. Home paths become `<home>`, other machine paths `<path>` and email addresses `<email>` before filing, and `rewrote` says so; text that looks like it holds a credential is shown to you first. A failed filing is an error."),
    friction_class: {
      type: "string",
      // Mirrors FRICTION_CLASSES in src/factory/kaizen-file.js.
      enum: ["guard", "hook", "mcp_tool", "skill", "factory", "release", "ci", "docs", "other"],
      description: "For \"system\": the kind of friction; defaults to \"other\".",
    },
    signal: text("For \"system\": the rollups measure the friction moves, when known."),
    evidence_jobs: list("For \"system\": factory job ids that show the friction."),
    file_card: flag("For \"system\": also file the store's kaizen issue now, instead of leaving it to the loop."),
    error_code: text("Reports a Desk failure: the code its message gave, such as desk_push_blocked. Records the failure and the Desk version, host and sync status as system friction; `body` and `title` are then optional."),
  }, []),
  lesson_add: schema({
    scope: {
      type: "string",
      enum: ["personal", "desk", "team"],
      description: "Whose behaviour the lesson changes. \"personal\": this person's preference, on their LESSONS.md shelf. \"desk\": how Desk's tools or an installed plugin's skills behave; name its `owner`. \"team\": every teammate's agents in a shared repository; needs `source`.",
    },
    topic: text("The rule's short name (line breaks are joined); a later lesson with the same topic replaces it."),
    body: text("The rule (line breaks are joined)."),
    owner: text("For \"desk\", where the lesson takes effect: skill:<plugin>:<skill>, tool:<Desk tool name>, brief (the brief every child agent gets) or foundation (the always-on using-desk text). Any other is kept as text."),
    repo: text("For \"team\": the path of your local clone of the team's repository. Defaults to the desk in a shared workspace."),
    source: text("Required for \"team\": where the lesson comes from, best as the decision record's path where the repository has _shared/decisions/, else who said it, where and when (YYYY-MM-DD)."),
  }, ["scope", "topic", "body"]),
  note: schema({
    to: text("The alias of the member the note is for, as in the roster (_meta/desks.md). Required unless `ack` is given."),
    subject: text("What the note is about; session start shows the first 120 characters. Required with `to`."),
    body: text("The note, in your own voice; over 8000 characters is seldom read. Relay someone else's thinking as your understanding of it, never in their words. Everyone in the workspace can read it. Required with `to`."),
    related: list("Links, best at most 10: https URLs, or paths relative to the workspace root."),
    ack: text("To acknowledge a note instead of leaving one: its path as session start listed it, or its file name."),
  }),
  desk_save: schema({
    desk: text("To save in another desk for this call, pass its registered name, repo or absolute folder from `desk_status` under `machine_desks`. A Crew requires membership there. When set, the reply includes `desk_root`. Omit to save in this session's desk."),
    content_home: CONTENT_HOME,
    paths: list("The paths to commit, relative to the selected desk root. Required unless `files` is given."),
    files: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: text("Where to write the file, relative to the selected desk root. To pass an artifact to another session, write it under the task's `handoffs/` folder: the reply gives the repository URL to hand over, never a path in a session or temp folder."),
          content: text("The file's full content, as UTF-8 text (at most 1 MiB)."),
          ...REVISION_GUARD,
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
      description: "For a client with no filesystem: files to write, then commit with `paths`. In a Crew, write to your own desk or `_shared/`. A refused entry (outside the desk or write prefix, in .git, .state/ or .github/workflows/, a link, or a task card someone else is editing) refuses the call before anything is written. Not with `tidy: true`. Required unless `paths` is given.",
    },
    ...REVISION_GUARD,
    message: text("The commit message."),
    tidy: flag("Pass true to commit a desk tidy or its undo: moved or renamed task cards already staged by task_update, track_update or git mv, plus _meta/organization.json."),
  }, ["message"]),
  improvement_open: schema({
    source: { type: "string", enum: ["andon", "friction_candidate", "reconcile_class", "desk_problem", "store_build", "evaluator", "loop_alarm", "flush_health"], description: "Where the card comes from; the card key is <source>:<id>." },
    id: text("The case's id: owner/repo#number for andon and store_build, ourostack/desk#number for desk_problem, 32 hex for friction_candidate, else a code from the source's closed list."),
    title: text("Leave out: Desk builds every title, and one given is not used."),
    evidence: list("Up to 10 pointers: job:<32 hex>, issue:<owner/repo>#<n>, pr:<owner/repo>#<n>, reconcile:<reason>@<count>, fingerprint:<hex>."),
    plugin: text("The plugin the improvement is in; defaults to \"desk\"."),
    signal: text("The rollups measure the improvement moves, when known."),
  }, ["source", "id"]),
  improvement_update: schema({
    key: text("The card's key, as improvement_next returned it."),
    claim_id: text("The claim_id improvement_next returned, if you took the card."),
    state: { type: "string", enum: ["shipped", "open", "closed_unverified"], description: "shipped (with countermeasure; may be omitted then), open (release the claim) or closed_unverified (with close_reason)." },
    countermeasure: text("The fix: its pull request, https://github.com/<owner>/<repo>/pull/<n>, or else what it was in words, which closes the card unchecked."),
    close_reason: { type: "string", enum: ["wont_fix", "duplicate", "not_reproducible", "reconciled"], description: "Why you close the card; required with state closed_unverified. A repeated close replaces it." },
    card_keys: list("Optional sibling card keys in the same cluster to ship or close alongside `key` in one atomic commit (up to 50)."),
    archive_friction: flag("Pass true to also mark and archive matching open friction log entries in the same atomic commit."),
  }, ["key"]),
})

export const TOOL_INPUT_SCHEMAS = Object.freeze({
  ...HAND_WRITTEN_INPUT_SCHEMAS,
  ...Object.fromEntries(Object.entries(ACTION_TOOLS).map(([name, tool]) => [name, tool.inputSchema])),
})
