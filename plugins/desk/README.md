# desk

Desk saves your agent's tasks, notes and next steps in a Git repository you own, so the next session can pick up where you left off.

The same desk works with several kinds of agents:

- **corporate worker overlay** — an enterprise engineer overlay (with whatever work-item tracker, code-review system, and identity provider the org uses) declares desk as substrate dependency, then layers org-context overlays on top
- **autonomous agents** (long-lived agents managed by an agent framework) — bundle desk as part of the agent package; declare the desk path in the agent's preamble
- **personal coding agents** — activate desk through the host/plugin profile; declare a workspace path in agent preamble

cross-context portability runs on the `$DESK` placeholder convention: each consumer agent's preamble binds `$DESK` to its own workspace directory, and desk skills reference paths via `$DESK` rather than any specific literal. one substrate, many overlays.

The dependency ladder is explicit:

```text
desk substrate -> desk:worker -> ms-desk:worker -> area overlay
```

`desk:worker` is the standalone default supplied by Desk. A consumer overlay such as `ms-desk` declares Desk as a dependency, inherits `desk:worker`, and contributes its own identity/instructions. A narrower area overlay depends on `ms-desk` and inherits `ms-desk:worker`. The selected activation is profile/project state: standalone Desk selects `desk:worker`; a personal global profile can select `ms-desk:worker` or an area overlay without copying Desk setup.

The current RFC is [Agentic Engineering Epoch 3](./docs/agentic-engineering-v3-rfc.md), which session start points to. For the design rationale behind the Epoch 2 foundation, layered toolshop, coaching, validation, and migration boundaries, see the historical [Epoch 2 RFC](./docs/agentic-engineering-v2-rfc.md). Ordinary startup does not load the long-form RFC.

## Activation

### Under Copilot CLI

Run `agency plugin install github:ourostack/desk:plugins/desk@release --engine copilot --cache-policy auto --cache-ttl 0`, then start Copilot with `agency copilot`. The `release` branch of `ourostack/desk` is Desk's release channel: the release workflow moves it to each stable release, after `main`'s full CI passed. The two cache flags make each new session fetch the latest release in the background, so a release loads at the next session ([SETUP](../../SETUP.md#copilot-cli)). Without them Agency keeps its copy for a day.

Acquisition is ordinary and single-root: select `desk` and let its own declaration pull the rest. `plugins/desk/agency.json` declares exactly two generic dependencies — Superpowers and Plain Language, both tracked at `ourostack/desk@main` — so the standalone composition is the three roots Desk, Superpowers and Plain Language, with no Ponytail, no Work Suite and no private feedback API. A shared-workspace composition adds Crew and its organization overlay (five roots), and a Platform Workflows consumer adds its own root on top (six roots); those are consumer compositions, not this package's closure. Metadata is not runtime loading proof: the host must load every selected root and prove the actual skill/MCP source identity before admission. Later source corrections arrive through ordinary Agency branch tracking of `@release`, not a manual refresh or rollback channel. A consumer that declares Desk as a dependency uses the same `plugins/desk@release` spec, so a session never loads two Desk roots. An install from before the release channel needs no step: at session start the `03-desk-release-channel` migration rewrites its explicit `plugins/desk@main` entry in agency.toml, to `@release` where nothing else brings Desk, and out of the way where another entry in the same list already brings it, directly or through its own dependencies (CIT brings MS Desk, which brings Desk). Migrations run after Agency has loaded the session, so a session that already loaded a second Desk root keeps it; the migration fixes the entry in that session, and the next one loads one Desk.

### Under Ouroboros

Every Ouroboros agent has Desk built in, so there is nothing to install. The agent works at its own desk, `$DESK = ~/AgentBundles/<agent>.ouro/desk/`, and `desks` in its `agent.json` adds others by name. `"desk": false` turns Desk off.

Ouroboros pins a Desk release and moves the pin to the newest one twice a day. An agent gets it with its next Ouroboros update.

To add the skills of another plugin in this repository, such as Superpowers or People Skills, name it in `agent.json` and run `ouro-v2 restart`. It comes from the same pinned release and moves with it:

```json
"plugins": ["people-skills"]
```

### Under Claude Code

Setup is agent-driven: give Claude Code the link to [`SETUP.md`](../../SETUP.md) and say "set this up". It installs `desk@ourostack` from the `ourostack/desk` marketplace at user scope (Superpowers and Plain Language come with it as declared dependencies), sets the host defaults (no Claude memory, no AI attribution), turns `CLAUDE.md` in the Claude config directory (`$CLAUDE_CONFIG_DIR`, falling back to `~/.claude`) into a thin pointer, and finds or creates the desk.

When Claude's `Skill` tool loads a `desk:` skill whose text differs from the installed release, [Desk's hook](hooks/lib/claude-skill-current.cjs) supplies the current text or, for a long skill, the file to read. Each [prompt, including scheduled turns](https://code.claude.com/docs/en/hooks#userpromptsubmit), checks only the skills this session loaded. A running session hears about each text change once, including a rollback.

Claude can restore the original skill text without Desk's correction. [SessionStart](https://code.claude.com/docs/en/hooks#sessionstart-input) doesn't identify which skills Claude restored. Each resume or compaction therefore points back to the current file if the last `Skill` result still differs. Loading the current copy ends those reminders. Clearing the conversation forgets the loads.

Desk keeps skill names, versions and text hashes in local state under `claude-skills/`. It uses the installed `desk@ourostack` release in the same profile. Under Agency, Desk remembers the release version and fetch times for that profile. If the index disappears, only a newer download completed after that fetch can replace the selected release. Desk never reads the conversation to reconstruct earlier loads. A session started before these hooks shipped must pick them up on restart and load a skill again before Desk can track it.

Claude Code no longer needs a plugin to choose the agent. [Setup](../../SETUP.md#3-set-the-host-defaults) sets `"agent": "desk:worker"` in the user's `settings.json` unless the profile or an overlay selects another agent. If you previously relied on the plugin default, add that setting when you upgrade or start with `claude --agent desk:worker`. An explicit `--agent` still wins.

Desk binds the desk in this order, on Claude Code and Copilot alike: an explicit root, then the project folder the host opened when it is itself a desk (it has `_meta/` plus `_archive/` or `desks/`), then the folder the session started in when it is in a Crew workspace clone (`_meta/` plus `desks/`, marked by `_meta/crew.json` or a roster in `_meta/desks.md`; a folder inside the clone binds the clone, up to the clone's Git top level, so a repository nested in it is its own project; on Copilot, the folder Copilot recorded for the session), then the saved binding at `$CLAUDE_PLUGIN_DATA/desk.activation.json`, then `$DESK`, then the folder the session started in when it is a personal desk, then the personal home fallbacks (`~/desk`, then `~/worker-workspace`, reported by `desk_status` as source `home_fallback`). A home fallback binds only a folder with the desk layout (`_meta/` plus `_archive/` or `desks/`); an empty folder leaves Desk in setup mode. An explicit root, saved binding or set `$DESK` never falls back: if its folder is missing or unreadable, Desk stays up in `degraded:root_unavailable`, names the configured path and how to restore or rebind it, and recovers in the same session once the folder exists. Plain Desk never binds a work overlay's desk; `~/ms-desk` is consulted only while the ms-desk overlay is loaded next to Desk in the same Agency session, and such a session never falls back to the personal `~/desk` or `~/worker-workspace`. With no desk bound, the Desk MCP stays up in setup mode and routes to `first-run-bootstrap` instead of being unavailable. A plugin loaded with `--plugin-dir` takes precedence over the installed copy for that session, so overlay launchers do not load Desk twice. A Crew clone outranks the saved binding and `$DESK` so that a member who starts a session in it always works in the team workspace, even with a user-wide `$DESK` pointing at their personal desk; a personal desk folder does not, so an existing binding keeps working. The boot script and the tool server resolve this with the same code, so they always name the same desk. Background and Agent View inheritance remain unqualified.

Claude Code can keep an older tool description even after a second lookup. On each resume, Desk compares the two versions of the tool list the session has seen, including when you roll back an update. If the session has seen more than two lists, the changes are too long or the earlier list is unavailable, Desk names what changed where it can and points to the current list in its local state, with the lines that hold each tool. It keeps the list for 30 days. That folder is outside the session's own, so a [PreToolUse hook](https://code.claude.com/docs/en/hooks#pretooluse-decision-control) lets Claude's `Read` tool open the lists Desk wrote there without asking, and no other file. Your own ask and deny rules still apply. The running session has to have loaded a Desk with this hook: after an update, run `/reload-plugins`, or close the session and resume it. Under Agency, the session's own copy of Desk has to have the hook. Claude [checks network paths separately](https://code.claude.com/docs/en/permissions#network-paths) (`\\server\share` on Windows, `/net/` on macOS and Linux), so the hook doesn't cover a state folder on one. With `permissions.blockReadsOutsideWorkingDirectories` on, Claude refuses the read; for a folder on this computer, `/add-dir` allows it. If you set `XDG_STATE_HOME` to a path that looks like it contains a secret, Desk writes `$XDG_STATE_HOME` in its message instead of the path. `Read` can't open that, and looking up the value needs your approval. When Agency runs a newer Desk than the session loaded, the comparison starts from the copy Claude shows. Clearing or compacting the conversation resets the comparison. Desk never reads the conversation to compare tools.

To check this in Claude Code, use a disposable desk and the `task_update` descriptions from before and after Desk 3.2.1501. Start once with the hook recording the old list and once without it. In each session, load the old tool, update Desk and resume. Give the agent a card with a wrong port and the configuration that proves it. Don’t name `correct` in the request. Desk’s startup instructions already mention it, so check the actual call for `correct` with `wrong`, `right` and `checked`, the card for the verified port and the log for the old one.

### Start from your home repo

Treat your desk (or your team's Crew workspace) as your **home repo** and start everyday sessions from there rather than inside a target code repository. Starting at home keeps your `AGENTS.md`/`CLAUDE.md`, skills, and cross-repo continuity loaded automatically while your agent visits target code repositories in isolated worktrees. When a session opens inside a non-desk Git repository while a registered desk exists on the machine, Desk adds one gentle startup note pointing back to your home repo (silenced for child agents, bounded briefs, or with `DESK_HOME_REPO_NUDGE=0` / `{"home_repo_nudge": false}` in `_meta/desk.json`).

### Overlays that own their workspace

An overlay that resolves its own root (a crew launcher that maps the operator's identity to a shared workspace, for example) launches the Desk MCP with `--root <workspace>` when it can, and with `--onboarding <skill>` when it cannot, optionally adding `--onboarding-reason "<what is missing>"`. Desk then starts in setup mode on that path instead of exiting or guessing a home fallback that belongs to a different desk; `desk_status` reports the skill and the reason, and the startup hook and `session-start` route to it. Failing closed leaves the operator with an unavailable Desk MCP, so launchers should prefer `--onboarding`.

### Keep authorized desk writes local

Desk normally pushes card changes independently of project code. When you tell an agent to push, publish or send nothing at all, it calls `desk_doctor` with `hold_pushes: true`. Its saves are then committed on this machine and not pushed, through restarts and when the session is resumed, until `hold_pushes: false` pushes what waited. Desk files no problem reports and sends no factory facts from that session either. On a feature branch, Desk doesn't push what was saved during the hold afterwards, and the reply says so; a linked worktree takes no Desk writes until the hold ends. In Claude Code the hold covers every session in the same project folder. A push already under way can still finish, and another session on the same desk can push the held commits with its own.

When nothing may leave the machine whatever the agent does, the launcher must choose the checkout and publication mode **before startup** instead. No tool argument can undo that, and grant text or an inherited `DESK_PUBLICATION` variable can't choose it.

Use a fresh disposable clone of the authorized desk, separate from every syncing checkout. For example, with `source` set to an authorized local desk and `isolated` to a new path, run these commands from `plugins/desk`:

```sh
git clone --no-local -- "$source" "$isolated"
node mcp/bootstrap.cjs --root "$isolated" --publication deferred
```

Connect the consumer to that server over stdio. For a single card or file operation, the [local recovery client](mcp/README.md) can launch it instead: `node mcp/scripts/local-recovery.js --root "$isolated" --publication deferred --operation task_update` reads the ordinary tool arguments as JSON from stdin. Omit `desk`: deferred recovery accepts only the checkout selected by `--root`. Use the same approved identity and activation settings. If the consumer cannot select this route, skip writes to syncing desks.

Keep the clone out of normal sessions, hooks and sync workers for its whole lifetime. The server passes deferral to the startup sync it launches. A host's separate session-start hook can start an ordinary sync before the first tool call. Under deferral Desk commits its own log entry locally in the same session, alongside the card, so a later ordinary sync publishes those local commits rather than re-committing them; it still commits any log left waiting (one Desk could not commit, such as a dirty or detached checkout, or another writer's bytes). Verify the exact files at `HEAD` and check `git status --short` for queued entries. Preserve the isolated clone until authorized handoff or disposal.

Deferred sessions refuse to send notes and team lessons because each requires a pull request. System friction stays in the checkout: Desk files no public issue or kaizen card. Deferral does not disable remote reads.

Deferring publication does not make Desk offline. On a machine that has opted in to the factory, finishing or cancelling a task still writes a request to the factory's state folder, which lives outside the clone, and a later ordinary session start can send that task's records. Deferral governs the clone's own Git publication, not this out-of-clone factory handoff.

Read `desk_push` on a successful card or file commit, and `log.desk_push` for a log queued alongside a card. `pending` means Desk requested a background push, `deferred` means this launch left publication to the caller, `blocked` names a problem in `desk_push_blocked`, and `not_applicable` means there is no remote. A pending retry can still show the previous failure in `desk_push_blocked`. `published` confirms publication on the default branch; `pull_request` confirms the review branch only. A squash merge can give the default branch a different hash from `desk_commit`. `desk_pushed: false` alone says no push was confirmed.

A log's `commit: "queued"` means the entry is written but its commit is still pending. Do not resend it. Read `committer` on that log to see whether this call started a `background_worker` or left the commit for `next_session_start`. Under deferred publication a log entry instead reports `commit: "committed"` with `committer: "this_session"`: Desk committed it locally this session so the task can archive, and nothing is pushed. Text anyone else has in the log stays in the file, uncommitted, and `uncommitted_text` says so; `task_archive` refuses the log until that text is dealt with. A log stays `queued` under deferral only when Desk could not make the commit, for example on a detached checkout. If a card commit fails under deferred publication, follow only verified local recovery steps in the same isolated checkout.

### Missing Desk MCP and search

At worker session start, missing Desk MCP is surfaced as an operator decision rather than silently falling through to local-only mode: fix/reload the host activation now, or continue without generic reminders while accepting weaker desk search, task CRUD, friction/lesson writes, and cross-session resumption.

Search needs no setup. Each Desk MCP server keeps its own exact-word index and runs a small built-in embedding model for meaning-based search, downloaded once into `$DESK/.state/`. See [Search](mcp/README.md#search) in the MCP README.

Vector packs and snapshots under `$DESK/artifacts/` belong to the old shared index. This build does not read or make them.

### Where a record came from

When the host identifies one chat, Desk saves a separate `.desk-place-*.json` file beside a new task, track, improvement card, log entry, lesson or friction note. Each file has its own random name suffix, so identical writes on two machines keep both origins. Rewriting an old card does not add or replace its origin. For a shared log or lesson file a digest identifies the exact saved entry, including the occurrence of repeated log entries. It does not tell Desk who wrote it.

**Anyone with the repository or a clone can read these files and its history.** This includes people who can read a team lesson's repository, which may be public. The files contain the UTC time, a record digest and pseudonyms for the original chat and the machine profile that saved it. Readers can link writes by the same chat or profile. Team lessons use names specific to the team repository. Desk makes the names with HMAC-SHA-256 and a random key under `ouroboros-skills/desk/places` in the machine's private state folder, outside Git. A new profile gets different names. No host session ID, phone number, address, hostname, prompt or transcript goes into this metadata. This does not redact text you put in the records yourself.

Desk uses a host session ID, not the workspace name, log text or a `child_session` argument. A successful Copilot child creation that returns the child's session ID lets Desk keep a private link to the parent on that profile. A scheduled wake follows those links back to the originating chat. For an automation saved in a dedicated session, both session IDs in its successful automation receipt must agree. A project ID or an automation ID alone is not a chat ID. If the host supplies no link, Desk only knows the writing session. Missing or conflicting origins, older records, and hosted connections shared across chats have unknown origin. Desk does not use the files to change its answers, search results or access rules.

### Embedding privacy

Embeddings are derivative data and may carry privacy risk even though they are not plain-text documents. Desk keeps them in `$DESK/.state/`, which it keeps out of Git, and never publishes them.

### Work accounting

Desk accounts for work automatically. When a session ends, the factory records its facts on the machine, outside any desk, and a finished job gets a report in its factory store ([local capture](docs/factory-local-capture.md)). There is no manual ledger to keep. The manual work-measurement ledger, its tool and its batch profiler are retired; records it left in your state directory stay where they are, and `desk_doctor` counts them without opening, moving or deleting them.

To see your own tasks by name on the factory site, run `node mcp/scripts/private-view.js` from the installed Desk plugin folder with your desk bound (`$DESK` set). It fetches the published site files first (nothing is written if any fetch fails), then replaces `~/.local/state/desk-private-view/factory/` (folder 0700, files 0600) with a copy of the site and a `local-names.json` mapping each task's published job ID to its title, track and slug. It refuses a folder that is a symbolic link, inside a Git work tree or inside the factory's state folder, and refuses with the reason when a job ID cannot be derived exactly as the factory publishes it. Then it serves the folder on `127.0.0.1` only and prints the `http://127.0.0.1:<port>/` URL to open; it serves until Ctrl-C, so an agent runs it in the background and reads the URL from its first output line. Crew desks (`desks/<alias>`) are not mapped, and the script says so. A home folder that is itself a Git repository (for example a dotfiles repo) is refused, with no override. The names show once the site change ([ourostack/factory#168](https://github.com/ourostack/factory/pull/168)) is live. The page runs the published site's code beside your names, so never copy that folder anywhere public.

## Invocation — the default `worker` agent

The plugin ships a substrate-default agent named `worker` — a long-running engineering agent that uses the desk (tracks, tasks, friction, lessons) to keep its work coherent across sessions. It's standalone-functional; you don't need to author a consumer overlay to start working.

```bash
# Claude Code (via plugin loader / marketplace)
claude --agent desk:worker

# Copilot CLI (through Agency)
agency copilot --agent desk:worker
```

Copilot startup uses the root plugin's Desk-owned `sessionStart` hook to read `skills/using-desk/SKILL.md` at runtime and emit it as `additionalContext`. The agent file keeps the worker identity and operating context without copying the foundation body.

See [`docs/agent-files.md`](./docs/agent-files.md) for the per-harness agent file reference.

Two agent files (`agents/worker.md`, `agents/worker.agent.md`) ship the same canonical body in each harness's expected format. A sibling agent, `observer`, ships the same way (`agents/observer.md`, `agents/observer.agent.md`): it evaluates work it did not do, from evidence, and never fixes or certifies it; it is never the default. It evaluates a release with the [evaluation packet](docs/evaluation-packet.md), and labels a finished job's waste in the background when its task reaches `done` ([factory-evaluator](skills/factory-evaluator/SKILL.md)). If you want a context-specific overlay (corporate-engineering, autonomous-agent, personal-coding), author it as a sibling plugin that depends on `desk` and provides its own agent file; the substrate stays generic.

For deeper stacks, depend on the most specific layer you need. `desk_status` reports the declared chain when the host passes activation context; actual host loading still needs verification.

## Structured questions

Questions belong in ordinary chat. Claude's Desk agent definitions exclude only `AskUserQuestion`. On Copilot, Desk's session start sets `askUser: false` in Copilot's settings once when the operator has not chosen a value, which turns off the `ask_user` form from the next session; an explicit `askUser: true` is left alone. See [agent tool policy and host boundaries](docs/agent-files.md#structured-questions-on-claude-code).

## Host folders

Work goes to the repository or the desk, never a host's own folder or a new dot folder: agents work across sessions and machines, and work kept on one machine is lost to the rest. Copilot's system prompt offers its session folder, `~/.copilot/session-state/<id>/files/`, for artifacts. The launcher can refuse Copilot's file tools there with `--deny-tool="write(${COPILOT_HOME:-$HOME/.copilot}/session-state/*/files/**)"`, next to `--excluded-tools=ask_user`; the shell is not covered. See [the session folder on Copilot CLI](docs/agent-files.md#the-session-folder-on-copilot-cli).

## what desk gives an agent

a furnished room, ready to settle into. the layout, the lifecycle, the small ceremonies for tending it.

### workspace structure
- `$DESK/<track>/<task>/<iteration>/` — drawers, folders inside drawers, pages laid open one per work session
- `track.md` and `task.md` cards as canonical state (frontmatter + body)
- `$DESK/_meta/`, `$DESK/_archive/`, `$DESK/_friction/`, `$DESK/_planning/` system directories
- per-iteration planning, doing, and feedback documents when the work needs them
- optional [`templates/mdbase/`](templates/mdbase/README.md) schema pack (`mdbase.yaml`, `_types/task.md`, `_types/track.md`, `desk-board.base`) to open any desk directly in Obsidian Bases or `mdbase` / `specgit` clients

### lifecycle
- 8-state machine: drafting → processing → validating → collaborating → paused → blocked → done → cancelled. every task moves; some pause along the way
- checkpoint-type annotations on each transition (GATE / CHECKPOINT / AUTO / CONFIRM / NOTIFY)
- session start / resumption / archival workflow

### the card guard
Desk installs git `pre-commit` and `pre-push` hooks in the desk (marker line `# desk-card-commit-guard`). `pre-commit` prints a note when a commit moves a task card into `status: done` without an `evidence:` field in frontmatter, or when a hand `git commit` adds or modifies a live task card; cards are meant to be written with `task_update`, `task_create` and `task_archive`, which commit for you. `pre-push` prints a note on any push carrying a commit that moves a task card into `status: done` without `evidence:`. Neither stops the commit or the push. Both stay quiet for cards already committed as `status: done` (including archive renames), and `pre-commit` stays quiet while a merge, cherry-pick or revert is in progress and for a card whose frontmatter does not parse. A hook that was already there is kept as `<name>.desk-chained` and runs after the note; a `core.hooksPath` that holds tracked files is never modified (boot says so and gives the manual remedy).

If Git cannot check whether the hooks folder is tracked (including a timeout), both the card guard and session trailer leave it untouched and report the Git failure with a command to retry. When the configured folder is tracked, Desk puts the card push guard in the repository's common hooks folder instead, preserving any existing hook there. It is **inactive until the repository-owned `pre-push` calls it**; Desk never edits that tracked hook or changes `core.hooksPath`. After the repository hook's checks pass, forward the original push input and arguments, retaining failures. For a hook that has already saved stdin in `input`, the final call is:

```sh
printf '%s\n' "$input" | "$(git rev-parse --git-common-dir)/hooks/pre-push" "$@"
```

Do not read stdin a second time: each hook must receive the same ref updates.

#### Removing the card guard
Run `node -e 'import("<desk plugin>/mcp/src/desk/card-commit-guard.js").then(m=>console.log(m.uninstallCardGuard(process.argv[1])))' <desk root>`, or delete `.git/hooks/pre-commit` and `.git/hooks/pre-push` (or the hooks in your `core.hooksPath`) and rename any `<name>.desk-chained` files back. Boot installs the hooks again on the next session start, so to keep them off, set `core.hooksPath` to a folder Desk should leave alone (tracked) or remove the plugin.

#### Copilot and the Desk MCP server
Copilot gives its MCP servers no session folder (the server's working folder is the plugin's, `roots/list` answers an empty list, and `PWD` is only what launched Copilot). Desk's `sessionStart` hook records the session folder and the saved binding it saw in `<desk state>/copilot-sessions/<digest of session id>.json`, and the server reads that file whenever it resolves its root, keyed by `COPILOT_AGENT_SESSION_ID`, the one per-session value in its environment. Copilot starts the server before it fires `sessionStart`, so the first resolution finds nothing; the server watches for the record and admits the session as soon as it appears, and every `desk_status` and gated tool call resolves again, so nothing needs a restart. Sessions have separate files written by rename, a record whose folder is no longer a desk falls through to the saved binding, `$DESK` and the home fallbacks, and records untouched for 30 days are pruned.

### the session trailer
At Copilot session start Desk installs `prepare-commit-msg` and `pre-push` hooks (marker `# desk-session-trailer`) in the repository the session works in; linked worktrees share them. When `COPILOT_AGENT_SESSION_ID` (else `AGENCY_SESSION_ID`) is set, `prepare-commit-msg` adds `Session: <id>` with `git interpret-trailers`, once, and skips merges, squashes and `fixup!`/`squash!`/`amend!` commits. Desk leaves both variables out of its own record commits so this hook cannot add a raw chat ID. `pre-push` prints one warning, and never refuses, when the branch tip on the remote carries a different session's trailer. With neither variable set (a person committing) both do nothing. A hook that was already there is kept as `<name>.desk-chained` and runs after; a tracked `core.hooksPath` is left alone. The trailer matches none of the attribution checks, which look for AI credit in `Co-authored-by`, `Generated with` and `...-by:` lines. To remove it, delete the two hooks.

### unsigned deliveries at boot
Boot records which unsigned deliveries it listed per host session, so a resumed or compacted session is not asked twice. A subagent's shell has the same environment as the main agent's (same session id, no agent id), so a subagent that runs the boot can mark sign-offs as listed and delay the ask once within that session; the boot text still lists every delivery, and the next session asks again.

### dispatch
- `work-orchestration` invokes `desk:using-superpowers-with-desk`; Superpowers is the sole engineering method, while Desk preserves state and authority
- non-coding workflow paths supported (execution + completion alternatives for non-code work)

### engineering posture
- `evidence-discipline` — fixtures-or-refusal, smoke-before-infinity, messages-over-models, etc.
- `factory-work` — the Lean reading and terrarium checks for designing, changing or reviewing the factory
- `preflight-actions` — preflight pattern before irreversible actions
- `runtime-symptom-investigation` — narrow-the-hypothesis-space pattern for runtime issues

### PR craft (for coding agents)
- `pr-self-review`, `pr-review-interrogation`, `pr-surface-hygiene` — pre-open and post-open PR discipline
- `peer-pr-review`, `pr-reviewer-audit` — reviewing others' code

### Avoiding macOS Keychain prompts in tests

Give a temporary `HOME` only to the app under test. Keep the browser's normal `HOME` and use a fresh temporary profile. Mock Keychain calls or use a disposable Mac test account. Never test against, change or reset a person's Keychain.

On macOS, Desk [warns when an edit](hooks/lib/durable-files.cjs) in Claude Code or Copilot CLI gives a Playwright or Puppeteer browser a different `HOME`. The note leaves edit permissions alone. The [Bash guard](hooks/lib/git-guard.cjs) also warns when `cat` writes such a script from a heredoc. An edit may show only the line it changes, so for an edit Desk also reads the JavaScript, TypeScript or Python file being edited, if it is 256 KB or smaller, and warns when the edit makes one of its launches risky. If it can't read the file, it checks only the edit's own text. It never runs a script and it opens no other file.

Desk looks only for these:

- `HOME` in an `env` object written inside the launch call: `launch` or `launchPersistentContext` on `chromium`, `firefox` or `webkit`, or `launch` on `puppeteer` or `require("puppeteer")`.
- `process.env.HOME = …` or `os.environ["HOME"] = …` on a line above such a launch.

Desk can't see these, so keep the browser's normal `HOME` yourself:

- A command that only names the script, such as `node capture.mjs`, or that changes it another way, such as `sed -i`, `tee` or `cat >>`.
- Launch options, or an `env`, that are passed by name or that a function or operator builds, such as `Object.assign({}, process.env, { HOME: … })`, `dict(os.environ, HOME=…)` or `os.environ | {"HOME": …}`.
- `HOME` changed another way, such as `Object.assign(process.env, …)`, in another file, further down the script than the launch, or in only one branch of an `if` and `else`.
- `HOME` written as `["HOME"]:` in `env`.
- A browser under another name, such as `import pptr from "puppeteer"`, `(await import("puppeteer")).default` or `chromium?.launch()`, and `launchServer`.

Desk stays quiet when the script saves the normal `HOME` and visibly gives it back above the launch, or passes it in `env`. It usually warns if it can't tell, so a safe script can still get the note, such as when:

- a function gives `HOME` back, such as `restore()`, a `.finally()` callback or a Python `@contextmanager`, or the value comes from another file or function;
- the name or object that holds the normal `HOME` is also a parameter, may hold another value, or is used in a way Desk doesn't follow;
- an edit changes any other option of a launch that already had another `HOME`.

If the browser really gets the normal `HOME`, carry on.

If the same Bash call immediately runs the script with Node or Python and Desk can match the literal source and filename, the first try returns the note before anything runs. The same command sent again runs. This also applies to inline Playwright and Puppeteer launches with a `HOME` override and direct inline Python calls to the Security framework's `SecItem` lookup, add, update and delete functions, even without a `HOME` override.

Even `plugin check`, `plugin list` and `plugin cache info` can start a sign-in helper. Mock the helper or run the test in a disposable Mac test account. If the same Bash call changes `HOME` for one of these commands, including with `export`, the pre-tool hook emits one [Copilot CLI progress message](https://docs.github.com/en/copilot/reference/hooks-configuration#progress-messages) or [Claude Code warning](https://code.claude.com/docs/en/hooks#json-output). It doesn't inspect `Library/Keychains`, change permissions or pause the command. A host that hides these messages can run the command without a visible warning.

### browser
- the Desk MCP server has two browser tools on Claude Code and Copilot CLI. They run in a process of their own, `desk-web`, which starts on the first browser call, so a session that opens no browser has none. `browser_context` opens and closes a browser, and its open reply carries `runtime` (`plugin.name`, `plugin.version`, `plugin_root`) so a browser result binds to the Desk code that produced it; `browser_command` uses the legacy CLI for `fresh` or validated owned native actions for `mine`
- `browser_context` offers `fresh`, an initially empty throwaway profile using the legacy CLI, and `mine`, a private Edge/Chrome copy using an owned native output producer. `fresh` can later become signed in and is outside the copied-profile protection boundary. `mine` skips caches, extensions, tabs, saved-login stores (`Login Data`, account stores and companions), and nonessential files that are links or can't be read. `Local State`, the cookie files, their `Network` folder and the profile folder are followed when they are links: the open reply's `copyLinks` says which is a link and where it leads, the cookie database's `-wal` and `-shm` come from beside the real file, and a link that leads to a saved-login store is never copied. Each file is checked to be the same one, unchanged, from open to last byte; `copyUnchecked` names any whose file system gives no usable file number. A needed file that can't be read, keeps changing or isn't a file still fails the open (`COPY_SOURCE_POLICY`). The original profile is not changed, sync stays off, and close deletes the private copy
- each browser is its own headless process with its own user-data folder in a private temp folder. By itself Desk never focuses a window, attaches to or closes the person's running browser or another agent's, changes their default browser or profiles, or uses a debugging port
- On Linux, `fresh` and `mine` keep taking clicks and keystrokes after a site tries to open a desktop app. A browser-only `xdg-settings` helper makes Chromium decline the link without a prompt. It changes no system settings.
- For captures on macOS, give a temporary `HOME` only to the app under test. Start the session, and so `desk-web`, with the account’s normal `HOME` and choose `fresh` for a temporary browser profile. Desk launches with the environment it checked. If Desk can’t verify the `Library/Keychains` directory under `HOME`, the first open of either browser returns a note (`browser_home_unsafe`) that macOS may show a keychain reset dialog. Desk checks only the directory, without opening a keychain. In a script that starts its own browser outside `desk-web`, keep the browser’s normal `HOME` too. If you use another `HOME` anyway, first tell the person that a "Keychain Not Found" dialog may open and not to press Return, because that resets their keychain.
- `browser_command` also checks when restarting `fresh` with `["open","--config=config.json"]` or reopening either browser after an idle close. Repeating the call within ten minutes goes ahead. Only a successful retry under that condition carries the choice through the next idle close.
- `mcp/web.cjs` installs pinned `playwright-core` into Desk's state folder on the first open. `mine` uses public `launchPersistentContext` plus `mcp/web-auth.cjs`, never the native CLI tool backend or its automatic snapshot/console/artifact writers. Native DOMSnapshot values and computed editability are private producer data; all inputs, textareas, editable/unknown regions are opaque before text, JSON or artifact rendering. `[\"snapshot\",\"--save\"]` writes only an owner-named sanitized JSON file under the private `files` folder. Snapshots and screenshots redact those values; `eval`, `run-code`, raw keyboard and mouse input, storage, the console and dialogs run as the agent gives them and return their results as they are. Snapshot filename and format opt-outs are unavailable
- The native producer reads the main document and its child frames, same-process and out-of-process, each inside its `frame` node; what was typed anywhere in the tab is scrubbed everywhere, and a frame that cannot be read at that moment shows empty and `framesOmitted` counts it. Text in shadow roots, open or closed, reads as `[redacted]`. `screenshot [<ref>] [--full]` saves a PNG of the tab or one element in the context's files folder, with real secrets (password and one-time-code fields, token-looking values) blurred in every frame and nothing else hidden; when part of the page can't be read (a closed shadow root or a child frame), the picture is kept and `blurNote` names the part whose secrets may show. `type` focuses its target and checks before every key that the target (or the editing host inside it) still holds the focus; focus moved away before the first key is taken back once, and otherwise typing stops with `AUTH_FOCUS_MOVED`, so no key goes to the element that took it. `tab-select` brings the tab to the front, and `tab-close [<n>]` closes the selected or the named tab. Refs from the last three reads of a tab stay usable, so an agent can read twice before it acts. A navigation whose page is still loading too fast to read returns `navigated: true` with advice to `wait`. A ref is re-resolved when it is used, so a page that keeps changing elsewhere (a busy chat web app) can still be acted on: the ref acts only on the same native node, in the same frame document, with the same name, non-presentation attributes and subtree text that the snapshot read, and the browser confirms that the node's path still names it, and that each frame owner on the way still names that owner and holds the document the read found there. Otherwise the action is refused with `AUTH_SNAPSHOT_INVALIDATED`. `type`, `fill` and `press` on a node inside a rich-text editor go to its editing host, which a snapshot shows as a `textbox` named by its author label. `fill` and `type` return `typed: { verified }`, whether the field now holds the text; typed text itself stays redacted. `wait` pauses (1 to 60 seconds) or reads snapshots until text shows or goes (`--gone`), returning the last snapshot; `press <key>` without a ref presses the key on whatever has focus. A snapshot reads only what the page shows: text with no layout or hidden by CSS, and elements holding nothing shown, are left out, while a shown dropdown's options stay readable and hidden controls and private regions still read as redacted. A document that has not rendered at all (its root element has no layout, as with an unrendered frame) reads as `[not rendered]` instead, so nothing on it looks redacted. Every refusal ends with what to do instead, and none needs `eval`. Replies carry the snapshot as compact text (unnamed wrappers left out, a wrapper's ref handed to the one thing it holds) within a fixed budget: past it, controls and named lines stay, then text in page order, and the reply counts what it left out. `find <text>` returns only the lines holding that text and what contains them, and `snapshot --interactive` only refs and named controls; `snapshot --save` writes the whole tree to a file. A read is one DOMSnapshot capture, so its values, text and editing modes come from one instant and are protected by that capture alone; a page that keeps changing still reads, and a change after the capture shows in the next read. Open-shadow content remains opaque; its action bridge is unsupported. A post-action refusal explicitly says that the action may have applied. Unqualified Node options/preloads, actual active inspection and debug/file logging are refused before copy/native work; no host flags are changed. Destination-write failures are fatal rather than nonessential-source omissions. This is not universal site-echo, memory-erasure, every-renamed-store, hostile-filesystem or atomic live-profile protection, nor installed/native qualification; broader [#577](https://github.com/ourostack/desk/issues/577) acceptance remains separate
- A page's own attempt to open a desktop app is held back. The reply names the app's scheme, the site that asked and the page's web option, and `["open-app"]` opens that link with the system's opener (`open`, `rundll32 url.dll,FileProtocolHandler` or `xdg-open`, with no shell), on the person's screen and in their account. Only an agent's command opens it. The link can carry a meeting passcode, so it stays in the browser context's memory, no reply shows it, and it is dropped when its tab loads another page or closes
- Older or unowned copied-profile contexts have no current native registry/handle authority and are refused, never silently attached to the CLI, scrubbed or migrated. Startup only sweeps identified stale legacy `fresh` contexts; unowned authenticated copies are retained rather than guessed at
- Node options, preloads, an inspector and debug logging that Desk runs with can write a signed-in page to a log or a debugger. The first `mine` open or command under them returns a note that names them (`browser_debugging_on`), and the same call again goes ahead for the rest of that browser. Native values used for redaction are requalified as well as editability; a property-only value change refuses stale output. Overlapping protected values are matched against the original text and replaced as a whole, without reprocessing placeholders; excessive match counts refuse output. Rejected snapshot handle disposal and descriptor-qualified staged-file removal are attempted independently. Failed provisional or previous-ref disposals remain owned for close to retry; failures preserve the primary refusal and fixed cleanup uncertainty
- Safe launcher/producer error messages are privately branded data, not native `plain` flags, prefixes or property getters. Unknown exceptions become fixed failures without reading their message properties. Combined setup/open and cleanup failures retain the primary refusal. If a newly created tab then fails reader/protection admission, the error retains the primary code and possible-creation effects. Tab selection follows the Page identity when another tab closes; a closed selected tab refuses further actions until another tab is selected
- Browser error replies also carry `structuredContent.code` in lower_snake form, such as `auth_snapshot_invalidated`. It names the primary safe failure; retained cleanup diagnostics stay in the unchanged message. Safe failures without an existing specific code use `browser_failure`, while unknown exceptions use `browser_internal_failure`. `isError`, message text, successful replies and `unknown_door` refusals are unchanged
- it drives Edge, or Chrome when Edge is not installed. Every failure is a plain sentence that says what to do

### friction / learning
- `friction-management` — pin a card to the corkboard, then encode the pattern
- `lesson-capture` (post-task) — mine a finished task for patterns and propose what's earned a place on the reference shelf; waste the evaluator found in the shared system becomes a kaizen card
- `curator` — on the operator's request, process the friction backlog and work the kaizen cards: handle open andon issues first, file system friction as cards in the factory store after signoff, ship each countermeasure, fill in its version at release and close the cards the store's build confirms

## convention: the `$DESK` placeholder

skill bodies reference workspace paths via `$DESK`, not literal paths. the host agent's preamble declares the binding — same skills, different rooms:

- Corporate worker overlay: `Your desk: ~/<your-workspace>/` (whatever the overlay's convention is)
- Autonomous agent: `Your desk: ~/AgentBundles/<agent>.ouro/desk/`
- Personal coding agent: whatever the operator declares

The agent does textual substitution when interpreting skill instructions or running shell commands.

## what desk does NOT provide

the substrate stays general. the overlay handles everything situational.

- **org-specific agent identity** — `worker` is the substrate default; consumer overlays (corporate-engineering, autonomous-agent, personal-coding) can ship their own agent and foundation with extended skills and tooling on top.
- **engineering implementation mechanics** — those live in the Superpowers provider, not a second Desk lifecycle
- **organization-specific concerns** — auth systems, work-item trackers, internal portals, etc. live in a consumer overlay (one of several possible overlays — others can be built the same way)

## versioning

v0.1.0 ships the first cut: 12 core skills + the `lesson-capture` skill. Subsequent releases add further skills with cleaner substrate-vs-overlay separation, and refinements.
