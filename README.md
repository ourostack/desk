<!-- ourostack:brand:start -->
<p align="center">
  <a href="https://github.com/ourostack"><img src="https://raw.githubusercontent.com/ourostack/.github/main/brand/headers/desk.webp" alt="Ouro curled beside a tidy wooden desk with papers, a card tray and a lamp, on a dawn meadow, with teammates' desks on the hills behind" width="100%"></a>
</p>
<!-- ourostack:brand:end -->

# Desk

**Your agent's work survives the session.**

- Tracks, tasks and lessons live in a Git repository you own, your desk, so tomorrow's session picks up where today's stopped, on any machine.
- Works in Claude Code, GitHub Copilot CLI, OpenClaw and any stdio MCP client (with Codex experimental via stdio MCP). An MCP server lets the agent read, search and update the desk.
- Agents that question the shape of slow work: they draw the whole path, probe a limit before accepting it, redesign when the actual is over twice the ideal, and a coordinator asks "what here is silly?" daily. In an informal check noted in [#2221](https://github.com/ourostack/desk/pull/2221), agents without the rules never probed; one with them drew the waterfall, wrote a probe and proposed a redesign.

[desk.ouroboros.bot](https://desk.ouroboros.bot) · [ouroboros.bot/desk](https://ouroboros.bot/desk/) · [The factory](https://ourostack.github.io/factory/) · [More from Ouro](https://github.com/ourostack)

**Status:** the plugin, with your desk in a Git repository, is stable and in daily use. The hosted connector for Claude is in beta: see [Hosted Desk](https://my.ouro.bot/). Desk ships through releases: the `release` branch holds the newest stable release, and installed copies of Desk update from it. `main` also carries merged changes that are not released yet.

**To set up, give your agent the link to [SETUP.md](SETUP.md) and say "set this up".**

**Or install it yourself.**

Claude Code:

```sh
claude plugin marketplace add https://github.com/ourostack/desk.git && claude plugin install desk@ourostack
claude --agent desk:worker
```

For a standing default, follow [Set the host defaults](SETUP.md#3-set-the-host-defaults). The full HTTPS address lets Claude check both dependencies without an SSH key.

GitHub Copilot CLI or any stdio MCP client (including experimental Codex):

```sh
git clone --branch release https://github.com/ourostack/desk.git ~/.local/share/desk-plugin
DESK=~/desk node ~/.local/share/desk-plugin/plugins/desk/mcp/bootstrap.cjs
```

Point your host's MCP config at `~/.local/share/desk-plugin/plugins/desk/mcp/bootstrap.cjs` with `DESK` set to your desk folder (or pass `--root <path>`). OpenClaw loads `plugins/desk` natively through [`openclaw.plugin.json`](plugins/desk/openclaw.plugin.json). See [SETUP.md](SETUP.md) for Copilot CLI, OpenClaw, Codex and generic MCP snippets.

Desk brings Superpowers (an engineering method) and Plain Language (a prose policy) with it. Enterprise launchers that resolve plugins directly from Git (such as Microsoft's internal Agency CLI) can install `github:ourostack/desk:plugins/desk@release` directly; see [SETUP.md](SETUP.md#enterprise-git-plugin-launchers).

A desk looks like this:

```text
my-desk/
  ouro-ui/                 # a track: one area of work
    track.md
    menu-fix/              # a task: one outcome
      task.md              # state, next step, links to evidence
      evidence/
  _meta/_friction/         # what got in the way, so it gets fixed
```

Desk is the product; **[Agentic Engineering Epoch 3](plugins/desk/docs/agentic-engineering-v3-rfc.md)** is the way of working it carries, and this repository is its home.

## Start from your home repo

Treat your desk (or your team's Crew workspace) as your **home repo**: start everyday agent sessions from there rather than inside a target code repository.

- **From your home repo:** your host automatically loads your `AGENTS.md` / `CLAUDE.md`, personal preferences, skills, and durable task state, and one session can work across any number of code repositories (cloning, opening isolated worktrees, running checks, and opening pull requests) without losing continuity.
- **From a code repository directly:** your host loads only that code repository's instructions and pins the session to one branch, so you lose home-repo context and cross-repo continuity.
- **Self-correcting nudge:** when a session opens inside a non-desk Git repository while you already have a desk or Crew workspace on the machine, Desk adds one gentle startup note pointing back to your home repo (without blocking intentional single-repo work; silence it with `DESK_HOME_REPO_NUDGE=0` or `{"home_repo_nudge": false}` in `_meta/desk.json`).

**Who can read a record's origin?** Anyone who can read the Git repository, including its history. Desk saves [separate origin files](plugins/desk/README.md#where-a-record-came-from) with a time and opaque names for the chat and machine, not their actual identifiers. Those names can link records. They do not restrict who sees the records.

## Plugins

The `ourostack` marketplace in this repository ships five plugins:

- **[Desk](plugins/desk/README.md)** (`desk@ourostack`): durable desk state, authority and approved delivery boundaries, with the `desk:worker` agent and the Desk MCP server.
- **Superpowers** (`superpowers@ourostack`): the engineering method, vendored from upstream. Installing Desk pulls it in.
- **Plain Language** (`plain-language@ourostack`): the prose policy for human-readable agent output. Installing Desk pulls it in.
- **[Crew](plugins/crew/README.md)** (`crew@ourostack`): the multi-person shared-workspace layer on top of Desk.
- **People Skills** (`people-skills@ourostack`): two skills for dealing with people, after Rob Fitzpatrick's *The Mom Test* and Dale Carnegie's *How to Win Friends and Influence People*. It works without Desk, and Desk doesn't install it: `claude plugin marketplace add https://github.com/ourostack/desk.git`, then `claude plugin install people-skills@ourostack`.

Hosts that resolve plugins directly from Git use these coordinates:

```text
github:ourostack/desk:plugins/desk@release
github:ourostack/desk:plugins/<name>@main
```

Desk itself tracks `release`; Superpowers, Plain Language, Crew and People Skills track `main`, where their merges deliver them.

## Repository layout

```
.claude-plugin/marketplace.json   # Claude Code marketplace (ourostack)
plugins/desk/                     # Desk plugin, MCP server, activation and browser
plugins/superpowers/              # Vendored Superpowers and its upstream lock
plugins/plain-language/           # Plain Language plugin
plugins/crew/                     # Crew plugin
plugins/people-skills/            # People Skills plugin
tests/desk/                       # Desk tests, kept out of the installed plugin
evals/                            # Offline evaluation contracts
scripts/                          # Validation and release checks run in CI
tools/unused-code/                # knip config for the Unused code check
```

## Unused code

All code has a purpose, so CI fails a pull request that leaves unused code behind. Run `cd tools/unused-code && npm ci && npm run knip` to find unused files, exports, dependencies and duplicate exports before you push; [`tools/unused-code/knip.jsonc`](tools/unused-code/knip.jsonc) lists the entry points and gives the reason for every exception, and the CI job is named "Unused code".

## Publish workspace saves through pull requests

A workspace can require Desk save/sync to publish through a branch, a pull request, and CI instead of pushing its upstream branch. Add this policy at the repository root through the repository's normal contribution path:

```json
{
  "schema_version": 1,
  "mode": "pull-request",
  "required_checks": ["your-workspace-policy-check"]
}
```

Save it as `.desk/publication.json`, using the actual check names that must succeed on every publication. They are a floor, not the whole gate. The policy must reach the upstream before it takes effect. Desk reads that fetched version, not an outgoing edit or a dirty working copy, even when your desk is a repository subdirectory.

With the policy enabled, Desk pushes the exact captured or replayed commit only to `desk/publish/<commit>`, creates or reuses its PR, and waits up to five minutes for all named checks, every check the base branch's GitHub rules or protection require, and every other check reported on that commit. All must finish passing; a pending or failing check the policy does not name still blocks the merge. If GitHub's branch rules or protection can't be read, the publication fails with that reason rather than merging, because an administrator's API merge would otherwise bypass them. Desk can wait only for a check it knows about. A check that the branch rules don't require and that hasn't reported yet, such as a commit status a person or a script posts after the push, is invisible until it first reports, so name every such check in `required_checks`. It reads every page of the candidate's GitHub status contexts and check runs, tracking context names and immutable run IDs rather than mutable results URLs. Missing checks never count as green, including a previously observed check that disappears from GitHub's response. Only a successful exact-head GitHub PR merge, fetched and verified against the actual upstream, counts as delivered. A changed, closed, or draft PR is not merged. The GitHub CLI must already have access to the upstream repository; non-GitHub publication needs a provider integration and fails rather than falling back to a direct push. Every publication PR also gets the `merge-when-green` label (override with `merge_label` in the policy) and an auto-merge request where the repository allows one, so a merge-when-green relay can merge it whatever the repository's auto-merge setting. A PR that conflicts with the base is rebuilt on the newest base and published again; one whose changes are already on the base is closed as superseded, with the evidence. A save still unmerged after ten minutes is named, with its PR link, in every Desk tool reply, under `## Unmerged saves` in boot, and in `drains status`.

If publication is blocked, the save stays local or on its contribution branch, not merged into the shared upstream. `desk_status` and the next save note expose the PR receipt, cause, and exact retry command. Fix the named check or prerequisite before retrying. The retry CLI exits nonzero and explains a blocked publication; a busy worker or intentionally skipped run remains a successful no-op. Recovery commands use PowerShell syntax on Windows and POSIX-shell syntax elsewhere, preserving literal path characters. This is a contract of the updated Desk worker, not a substitute for server-side branch protection: older workers, other clients, and API writers require separate enforcement and adoption.

## Releasing

<details>
<summary>For maintainers: how releasing works</summary>

Agency checks the branch for changes. Claude Code updates when the plugin version changes. The `ourostack` marketplace on `main` tells Claude Code to fetch Desk and its version from `plugins/desk` on `release`. The other plugins still ship from `main`. CI checks the plugin versions and branches with `node scripts/check-release-integrity.cjs` and `node scripts/check-dependency-channels.cjs`.

Desk releases from `main`. A pull request that changes Desk adds a changelog fragment under [`plugins/desk/changelog.d/`](plugins/desk/changelog.d/README.md) and leaves Desk’s version and changelog alone so parallel pull requests do not conflict. The [Desk release workflow](.github/workflows/desk-release.yml) builds the newest [verified commit](docs/ci.md), bumps the version on every release surface and folds its fragments into `plugins/desk/CHANGELOG.md`. A stable release moves `release` to that checked commit. In the same push, `main` either advances to it or records it as a second parent, keeping newer changes and their fragments pending.

The job that installs dependencies and checks the release holds only a read token. A separate job runs no npm or repository script, verifies that the checked commit changes only release surfaces and fragments and pushes it with Git hooks disabled. After publication, the workflow comments `Released in Desk <version>` on every pull request the release carries and adds a `released` label. For pull requests [delivered by a release](.desk/delivery.json), Desk looks for that label when a task is finished. Without it, the task still moves to `done`, and its card lists the missing delivery in `evidence_gaps`. Other plugins bump their version in the pull request and ship on merge.

</details>

## Upstream sources

<details>
<summary>For maintainers: how upstream sources works</summary>

Vendored Superpowers follows its upstream default branch. The [refresh workflow](.github/workflows/superpowers-upstream.yml) runs `node scripts/refresh-superpowers.cjs` to copy the selected upstream files byte for byte into `plugins/superpowers/`, update `upstream-sources.lock.json` and release a new Superpowers version, then [`scripts/superpowers-upstream-pr.cjs`](scripts/superpowers-upstream-pr.cjs) opens the `superpowers-upstream` pull request with upstream's release notes, runs CI on it, merges it when every check passes and dispatches the Desk release. When upstream crosses a major version, the refresh moves Desk's Superpowers compatibility floor with it, labels the pull request `superpowers-major` and files a `superpowers-major` issue to adopt what is new. A run is green only when the refresh reached `main` and the release was dispatched, or upstream had nothing new; anything else fails the run and files or updates one `upstream-refresh` issue that quotes each failed job's errors. Monday's run always reruns CI; the daily runs on other days rerun it only when upstream moved past the open refresh, and otherwise fail at once while that refresh is still not on `main`. The lock records which upstream commit each copy came from, as evidence, not a pin ([Epoch 2 RFC section 5](plugins/desk/docs/agentic-engineering-v2-rfc.md#5-work-source-and-continuity)). `node scripts/check-upstream-sources.cjs` compares every vendored public source against the lock and reports whether it is current, changed without selected-payload changes, needs human approval, or is blocked. A locked release commit whose own change vendors nothing counts as part of its release line when the next release diverges from it, and the report records that as `ancestry_basis: "release-line"`.

</details>
