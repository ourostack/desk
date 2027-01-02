# Set up Desk

**Operator:** give your agent the link to this file and say "set this up". Nothing else is needed.

**Agent:** follow these steps in order on the operator's machine. Run the commands yourself. Stop to ask only where a step says **Ask**. Report each step's result in one line.

Desk works on Claude Code, GitHub Copilot CLI, OpenClaw and any stdio MCP client (with Codex experimental via stdio MCP). Follow the section for the operator's host, or whichever hosts they use. More on Desk at [desk.ouroboros.bot](https://desk.ouroboros.bot) and [ouroboros.bot/desk](https://ouroboros.bot/desk/). The full plugin setup installs three plugins from `ourostack/desk`: Desk (durable work state and authority), Superpowers (the engineering method) and Plain Language (prose policy). It binds the operator's desk, a Git repository that holds their durable context. On Claude Code it also leaves Claude's own config directory as a thin pointer to that desk; Copilot needs no pointer when running with Desk's session-start hook, which applies its host settings.

**Claude config directory:** every Claude Code step below reads and writes the directory Claude Code itself uses: `$CLAUDE_CONFIG_DIR` when that variable is set, otherwise `~/.claude`. Resolve it once and use it in every step, so a throwaway or alternate profile never touches the operator's real `~/.claude`:

```bash
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
```

On Windows PowerShell, use `$CLAUDE_DIR = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { "$HOME\.claude" }`. The steps below write this directory as `$CLAUDE_DIR`. Run the `claude` commands in the same environment, because the CLI reads the same variable to find its own directory.

## Claude Code

### 1. Check prerequisites

```bash
claude --version && node --version && git --version && gh --version
```

- Claude Code 2.1.277 or later. If older, run `claude update`. The desktop app bundles its own Claude Code; this check is for the `claude` CLI the setup commands use, which can lag behind the app.
- Node 22.18 or later on macOS (Intel or Apple Silicon), Linux or Windows. It does not need to be the default `node`: Desk finds a compatible installed Node on its own. If none is installed, install it yourself (for example `nvm install 24`, or the platform's package manager), and change the default `node` if that helps other tools; involve the operator only for something only they can do, such as a password prompt. Desk ships a single pure-JS runtime pack that works across operating systems, CPU architectures and Node versions `>=22.18.0`.
- Edge or Chrome for the browser Desk ships. Windows always has Edge. Desk's first browser open downloads `playwright-core` from npm once, so the machine must reach the npm registry that time.
- `gh auth status` should be healthy so desk discovery can find the operator's desk repository. If it is not, give the repair (`gh auth login`) and continue; local discovery still works.

### 2. Install the plugins

```bash
claude plugin marketplace add https://github.com/ourostack/desk.git
claude plugin install desk@ourostack
claude plugin list
```

Installing Desk pulls in Superpowers and Plain Language. Expect `desk@ourostack`, `superpowers@ourostack` and `plain-language@ourostack` enabled. Use the full HTTPS address above: with the `ourostack/desk` shorthand Claude can check dependency versions over SSH even after it cloned over HTTPS. If all three are enabled, a warning about that lookup means Claude installed the marketplace copies. You don't need an SSH key.

Turn on automatic updates for this marketplace: in `$CLAUDE_DIR/settings.json`, add `"autoUpdate": true` to `extraKnownMarketplaces.ourostack` (the install just created that entry). Leave every other key as it is.

### 3. Set the host defaults

Merge these keys into `$CLAUDE_DIR/settings.json`, preserving everything already there (other tools may own hooks and settings in that file). Skip `agent` if the profile already selects an agent or uses an overlay that selects one.

```json
{
  "agent": "desk:worker",
  "autoMemoryEnabled": false,
  "attribution": { "commit": "", "pr": "", "sessionUrl": false }
}
```

- `agent` starts new Claude sessions as Desk's worker. An explicit `--agent` still wins. If upgrading from a version that set the agent in the plugin, set it here instead. To use the worker just once, run `claude --agent desk:worker`.
- `autoMemoryEnabled: false` keeps durable context out of Claude's machine-local memory, so it lives in the desk and syncs across machines and harnesses.
- `attribution` removes the AI attribution Claude Code adds to commits and pull requests, including the claude.ai session link cloud and Remote Control sessions otherwise add.

### 4. Make `$CLAUDE_DIR/CLAUDE.md` a thin pointer

The file must contain only this, byte for byte:

```markdown
# Pointer

Durable context — instructions, preferences, task state and memory — lives in the operator's desk, a Git repository, not in this directory. The Desk plugin finds the desk and loads its instructions at the start of every session; follow them.

- Do not use Claude's memory. Record anything worth keeping in the desk.
- Never add AI attribution: no `Co-Authored-By` trailers, no "Generated with" lines and no AI credit in commits, pull requests, code comments or documents.
```

If the file already has other content, or `$CLAUDE_DIR/agents/`, `$CLAUDE_DIR/skills/`, `$CLAUDE_DIR/hooks/` or `$CLAUDE_DIR/projects/*/memory/` hold anything the operator wrote:

1. Copy all of it to a dated backup outside `$CLAUDE_DIR` first.
2. **Ask** the operator whether anything there is still live. Once the desk is bound (step 5), move live rules into the desk's `AGENTS.md` or `_meta/`, and put historical material under the desk's `_archive/`.
3. Remove what was moved or declared obsolete. Leave anything another tool installed (for example hooks pointing at a local service) and say so.

Never delete Claude's own runtime state: session transcripts under `$CLAUDE_DIR/projects/`, history, caches or credentials.

### 5. Find or create the desk

Follow `plugins/desk/skills/first-run-bootstrap/SKILL.md`, Entrance A, from this repository. It looks for an existing local desk, then the operator's desk repository on GitHub.

**Ask:** present what Entrance A found and let a human choose among it, most likely first; with nothing found, offer a fresh desk. A working directory that already has the desk shape is one candidate in that ask, never an automatic bind. A session with no human able to answer stops right at this Ask: it reports the question and everything found, and does not pick an option, bind a desk, write `desk.activation.json`, or report this step complete — that report and stop is what finishing this step looks like for such a session, not something to read past on the way to binding anyway. See the skill's A3 for the exact rule. If the operator already has an Epoch 1 desk, use Entrance B instead.

Only once a human has answered this Ask, bind the chosen desk by writing this file, with the absolute desk path:

```json
{ "schema_version": 1, "desk": { "root": "<absolute desk path>" } }
```

to `$CLAUDE_DIR/plugins/data/desk-ourostack/desk.activation.json`, creating the directory if needed. The binding survives plugin updates. It applies wherever a session starts, except in a project folder that is itself a desk (it has `_meta/` plus `_archive/` or `desks/`): a session opened there uses that desk, on Claude Code and Copilot alike.

### 6. Start a new session and verify

Plugins and their MCP servers load when a session starts, so ask the operator to start a new Claude Code session. In it:

- the session runs as `desk:worker` (or the agent the operator selected), and the Desk foundation appears at startup;
- `desk_status` reports the bound desk root and its source;
- `desk:session-start` runs normally and offers work to resume or start;
- the `desk` server also lists `browser_context` and `browser_command`, and opening a `fresh` browser, then running `["goto","https://example.com"]`, shows the page title "Example Domain". Close it afterwards.

The browser is part of the default install, so check it here, but never let it block setup. The first open on a machine can take a minute while Desk installs `playwright-core`. Every failure is a plain sentence that says what to do, for example to install Edge or Chrome, or to check the internet connection. Retry once after the fix. If it still fails, or `example.com` is unreachable, report the browser as not verified, with the error, in your setup report, and continue; the rest of setup does not depend on it.

For a signed-in page, open `browser: "mine"`, which uses a private copy of the operator's own Edge or Chrome profile and deletes it on close.

If `mine` fails, do not use computer control, attach to the operator's running browser, open an interactive sign-in, extract profile data manually, or switch identity or transport to evade the refusal. Continue independent API or remote work. `fresh` has no inherited sign-in; it is not a replacement for authenticated access.

`COPY_SOURCE_PERMISSION` means a source filesystem operation returned `EPERM` or `EACCES`, including profile discovery, metadata checks, listing or reading. It does not prove which permission, privacy rule or managed policy caused the refusal. On macOS, the operator or administrator can review the app hosting the agent in System Settings > Privacy & Security. Apple's [file-access policy documentation](https://support.apple.com/guide/security/controlling-app-access-to-files-secddd1d86a6/web) describes user-controlled file access and Full Disk Access; neither the error nor Desk can establish or grant the required setting automatically. Full Disk Access may be relevant, but is not a guaranteed fix. Retry only after an authorized repair (and restart the host app if the OS requests it). On other platforms, have the operator or administrator review the host process's profile-folder access and system policy. Do not change permissions or weaken source checks as an agent workaround.

`COPY_SOURCE_POLICY` means a profile file or folder `mine` needs could not be read, kept changing while Desk copied it, isn't a regular file or folder, or is a link to a saved-password file. Its `role / stage / category / nativeCode` says which file and what happened. It is not a request for broader OS access. A needed file that is any other link doesn't fail: `mine` opens and says where the link leads. After either failure no signed-in copy was opened; its owner cleans up any partial private copy, or explicitly reports retained cleanup uncertainty. A diagnostic improvement is not an OS permission fix or proof that `mine` works on a particular machine.

If any of these fail, `desk_doctor` explains why. Desk never ends setup by being unavailable: with no desk bound it runs in setup mode and routes back to step 5.

**Daily habit — start from your home repo:** open everyday sessions in your desk (or team Crew workspace) rather than inside a target code repository, so your `AGENTS.md`/`CLAUDE.md`, skills, and cross-repo continuity load automatically while your agent visits target code repositories in isolated worktrees. If you open a session inside a code repository by mistake, Desk adds one gentle startup note pointing back to your home repo.

### Updating

With `autoUpdate` on, Claude Code refreshes the marketplace and its plugins in the background. Existing `desk@ourostack` installs switch to the stable release on that refresh. To update now, run both commands in order:

```bash
claude plugin marketplace update ourostack
claude plugin update desk@ourostack
```

Start a new session to use the update. The marketplace stays on `main` and gets Desk’s files and version from `release`. You don’t need to reinstall Desk or change the marketplace address.

## Copilot CLI

### 1. Check prerequisites

```bash
copilot --version && node --version && git --version && gh --version
```

Node, Edge or Chrome (for Desk's browser) and `gh` need what Claude Code step 1 lists.

### 2. Clone the release channel and register Desk MCP

```bash
git clone --branch release https://github.com/ourostack/desk.git ~/.local/share/desk-plugin
```

Add `desk` to `~/.copilot/mcp-config.json` (or `$COPILOT_HOME/mcp-config.json`), replacing `<absolute desk path>` with the desk chosen in step 4:

```json
{
  "mcpServers": {
    "desk": {
      "type": "stdio",
      "command": "node",
      "args": ["<home>/.local/share/desk-plugin/plugins/desk/mcp/bootstrap.cjs", "--root", "<absolute desk path>"]
    }
  }
}
```

This server has Desk's browser tools too. If the file still has a `desk-web` entry from an earlier setup, delete it, because it starts a second copy of them in every session.

To update later, run `git -C ~/.local/share/desk-plugin pull --ff-only origin release`.

### 3. Host settings

Turn off Copilot's machine-local memory and AI co-author trailers once so durable context lives in the desk and commits carry no vendor attribution trailers:

```bash
copilot config memory false
copilot config includeCoAuthoredBy false
```

When Copilot runs Desk as a loaded plugin, Desk's session-start hook sets `memory: false` on every start and sets `includeCoAuthoredBy: false` and `askUser: false` once when unset, leaving any explicit operator choice alone. Each change applies from the next session.

### 4. Find or create the desk

Follow Claude Code step 5's Entrance A and its **Ask**. Bind the chosen desk by setting `DESK=<absolute desk path>` in the operator's shell profile (most robust: Desk then never falls back to another folder), passing `--root <absolute desk path>` in `mcp-config.json`, starting Copilot from the desk folder, or putting the desk at `~/desk`. `desk_status` reports which one bound it.

### 5. Start a new session and verify

Start a new Copilot CLI session and check that `desk-desk_status` reports the bound desk root and its source (Copilot names Desk's tools `desk-<name>`, for example `desk-desk_status`). If Desk is loaded as a plugin, start with `--agent desk:worker` to select the worker agent directly.

**Daily habit — start from your home repo:** start everyday sessions from your desk or Crew workspace folder rather than inside a target code repository so your instructions, skills, and task state stay loaded across repositories. Desk emits one gentle startup nudge if a session opens in a non-desk Git repository while a registered desk exists on the machine.

### Enterprise Git-plugin launchers

Enterprise environments that manage plugins from Git through a company launcher such as Microsoft's internal Agency CLI install the Desk plugin directly (which pulls in Superpowers and Plain Language from `plugins/desk/agency.json`):

```bash
agency plugin install github:ourostack/desk:plugins/desk@release --cache-policy auto --cache-ttl 0
agency copilot --agent desk:worker
```

Leave out `--fetch-mode foreground` with Agency: fetching in the foreground slows startup and can trip the GitHub Copilot app's 30-second Agency startup timeout. Desk skips `~/desk` when an enterprise overlay is loaded, so set `DESK` explicitly there.

## OpenClaw

Desk ships a native OpenClaw plugin entry at `plugins/desk/openclaw.plugin.json` and `plugins/desk/openclaw.mjs` (plus `plugins/crew/openclaw.plugin.json` for shared team workspaces). It reuses the canonical `plugins/desk/skills/` tree and dispatches every Desk tool through `plugins/desk/mcp/src/server.js`.

1. Clone `ourostack/desk` on the `release` branch (`git clone --branch release https://github.com/ourostack/desk.git ~/.local/share/desk-plugin`).
2. Register `~/.local/share/desk-plugin/plugins/desk` in your OpenClaw plugin config with `{ "workspaceDir": "<absolute desk path>" }` (optional keys: `"person"` for a Crew alias, `"readOnly": true` to expose only read tools).
3. Start a new OpenClaw session and call `desk_status` to confirm the bound desk root.

## Generic stdio MCP and Codex (experimental)

Any stdio MCP client (Cursor, Windsurf, Codex CLI or Codex App, custom harnesses) can connect to Desk by launching `bootstrap.cjs` with Node 22.18+:

```bash
node ~/.local/share/desk-plugin/plugins/desk/mcp/bootstrap.cjs --root <absolute desk path>
```

Or set `DESK=<absolute desk path>` in the server's environment. Generic stdio exposes all Desk MCP tools, lexical and semantic search, and `desk_skill` (for reading Desk's skills when the host cannot load plugin skills natively), without native host hooks or default-agent activation.

- **Codex (experimental):** Connect Codex to Desk through the generic stdio MCP server above (or register `desk` in Codex's MCP configuration pointing at `plugins/desk/mcp/bootstrap.cjs` with `DESK` set). Native `.codex-plugin/` manifests, hooks and default-agent activation are not shipped yet; see the [hosts roadmap](docs/roadmap/hosts.md).

## Other hosts

- **Ouroboros:** see `plugins/desk/README.md` ("Under Ouroboros").
- **Orca:** [Orca](https://orca.dev) runs Claude Code in its terminals and its chat view, and Desk loads there from the Claude Code install above, so follow the Claude Code section; Orca needs no setup of its own. Checked with Orca 1.4.268: Desk booted and `desk_status` answered in both a terminal and a chat session.

The host defaults and the no-attribution rule above apply on every host; set them wherever that host keeps its user configuration.
