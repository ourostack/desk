// crew.js start: give a new or existing repository Crew's shape in one step, as a monorepo (the team's plugin in its own
// plugins/ folder) or a dual-repo workspace (the plugin in a separate tooling repository). A plan comes first and changes
// nothing; `apply` writes, commits and lands the change through a pull request merged at once. Starting deletes, moves
// and overwrites nothing: existing files stay byte-identical, and the root AGENTS.md only gains a section at its end.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs } from "node:fs"
import { writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { CIT_SHAPED, PR, bareGit, branches, fakeGh, git, mainFiles, noWait, onMain, pushFromElsewhere, secondClone, teamRepo, toBare } from "./_fixtures.js"
import { crewStatus, startWorkspace } from "../../../../../plugins/desk/mcp/src/crew/workspace.js"
import { checkMeetings } from "../../../../../plugins/desk/mcp/src/crew/meetings.js"
import { crewWorkspace, readCrewRoster } from "../../../../../plugins/desk/mcp/src/desk/crew-roster.js"

const NOW = () => 1767225600000
const TOOLING = { repo: "acme/team-tooling", path: "plugins/team", plugin: "team" }
const startCit = (repo, extra = {}) => ({ repo: repo.clone, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, tooling: TOOLING, wait: noWait, now: NOW, ...extra })

// A repository of its own at `at` in `dir`, holding `files`, for Git to record as a submodule.
async function addSubmodule(dir, at, files) {
  const inner = path.join(dir, at)
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(inner, file)), { recursive: true })
    await fs.writeFile(path.join(inner, file), text)
  }
  spawnSync("git", ["init", "-q", "-b", "main", inner])
  git(inner, ["add", "-A"])
  git(inner, ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "files"])
}

const bytes = (bare, file) => spawnSync("git", ["--git-dir", bare, "show", `main:${file}`]).stdout

test("start on an existing team repository: the plan lists what it adds and the folders outside Crew's shape, and writes nothing", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const before = git(repo.clone, ["rev-parse", "HEAD"])
  const plan = await startWorkspace(startCit(repo))
  assert.equal(plan.state, "plan")
  assert.equal(plan.setup, "dual-repo")
  assert.deepEqual(plan.changes, [
    { path: "AGENTS.md", change: "append" },
    { path: "_meta/crew.json", change: "add" },
    { path: "_meta/desks.md", change: "add" },
    { path: "_shared/decisions/README.md", change: "add" },
    { path: "_shared/landscape/README.md", change: "add" },
    { path: "_shared/meetings/README.md", change: "add" },
    { path: "desks/_template/AGENTS.md", change: "add" },
    { path: "desks/_template/README.md", change: "add" },
    { path: "desks/_template/_meta/friction.md", change: "add" },
  ])
  assert.deepEqual(plan.outside, ["context/", "guides/", "team/"])
  assert.equal(plan.declaration.shared_writes, undefined)
  assert.equal(plan.message, "Plan only: nothing was written. Starting a dual-repo crew adds 8 files and appends a section to AGENTS.md. These top-level folders are outside Crew's shape, and nothing in them is moved: context/, guides/, team/. Move their content into the shape with the team afterwards. Run again with --apply to make the change.")
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), before)
})

test("start a CIT-shaped repository as a dual-repo workspace: a merged pull request, every existing file byte-identical", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const { gh, calls } = fakeGh(repo.bare)
  const before = new Map(Object.keys(CIT_SHAPED).map((file) => [file, bytes(repo.bare, file)]))
  const result = await startWorkspace(startCit(repo, { apply: true, gh }))
  assert.equal(result.state, "published", result.message)
  assert.equal(result.pr, PR)
  assert.equal(result.commit, bareGit(repo.bare, ["rev-parse", "main"]))
  assert.match(result.message, /^Started: this repository is now a dual-repo Crew workspace\. The change merged in https:\/\/github\.com\/acme\/team\/pull\/12\./u)
  // Nothing that was there moved or changed, except AGENTS.md, which only grew at its end.
  for (const [file, content] of before) {
    if (file === "AGENTS.md") continue
    assert.ok(bytes(repo.bare, file).equals(content), `${file} must be byte-identical`)
  }
  const agents = onMain(repo.bare, "AGENTS.md")
  assert.ok(agents.startsWith(CIT_SHAPED["AGENTS.md"]), "the team's AGENTS.md text stays intact")
  const section = agents.slice(CIT_SHAPED["AGENTS.md"].length)
  assert.match(section, /^\n## Crew workspace\n/u)
  assert.match(section, /\*\*Facts\*\* go in `_shared\/landscape\/`/u)
  assert.match(section, /\*\*Agreed decisions\*\* go in `_shared\/decisions\/`/u)
  assert.match(section, /\*\*Shared meetings\*\* go in `_shared\/meetings\/`/u)
  assert.match(section, /separate \[acme\/team-tooling\]\(https:\/\/github\.com\/acme\/team-tooling\) repository/u)
  // Crew merges its own pull requests, so the team's workflow (which merges only copilot/ branches) is not named.
  assert.doesNotMatch(section, /merge-agent-prs|merge workflow/u)
  assert.match(section, /land through a pull request that the writer merges at once/u)
  assert.match(section, /\*\*Not yet in Crew's shape\*\*: `context\/`, `guides\/`, `team\/`\./u)
  assert.match(section, /join-crew/u)
  const files = mainFiles(repo.bare)
  for (const added of ["_shared/landscape/README.md", "_shared/decisions/README.md", "_shared/meetings/README.md", "desks/_template/_meta/friction.md", "_meta/desks.md"]) assert.ok(files.includes(added), added)
  assert.match(onMain(repo.bare, "_shared/meetings/README.md"), /^# Shared meetings\n/u)
  assert.equal(checkMeetings({ repo: repo.clone }).state, "ok")
  assert.equal(files.some((file) => file.startsWith("plugins/")), false)
  assert.deepEqual(JSON.parse(onMain(repo.bare, "_meta/crew.json")), {
    schema_version: 1,
    tooling: { repo: "acme/team-tooling", path: "plugins/team", plugin: "team" },
  })
  // The clone is on main at the merged commit, clean, with no leftover branch here or on "GitHub".
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
  assert.equal(git(repo.clone, ["rev-parse", "--abbrev-ref", "HEAD"]), "main")
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), result.commit)
  assert.deepEqual(branches(repo.bare), ["main"])
  assert.equal(git(repo.clone, ["branch", "--list", "crew/*"]), "")
  // Desk sees a Crew workspace with no member yet; status reports the setup and how to install the team's plugin.
  assert.deepEqual(crewWorkspace(repo.clone), { crew: true, roster: [] })
  const status = await crewStatus({ repo: repo.clone })
  assert.equal(status.setup, "dual-repo")
  assert.equal(status.tooling.install.copilot, "agency plugin install github:acme/team-tooling:plugins/team@main --engine copilot --cache-policy auto --cache-ttl 0")
  const created = calls.find((args) => args[0] === "pr" && args[1] === "create")
  assert.deepEqual(created.slice(0, 8), ["pr", "create", "--repo", "acme/team", "--base", "main", "--head", "crew/start-mjuohs00"])
  // Running it again changes nothing.
  const again = await startWorkspace(startCit(repo, { apply: true, gh }))
  assert.equal(again.state, "already_crew")
  assert.match(again.message, /already a Crew workspace/u)
})

test("start with a founder: the founder's desk and roster row land in the same change", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const { gh } = fakeGh(repo.bare)
  const result = await startWorkspace(startCit(repo, { apply: true, gh, founder: { alias: "test-founder", identity: "test-founder-placeholder" } }))
  assert.equal(result.state, "published", result.message)
  assert.deepEqual(readCrewRoster(repo.clone), [{ alias: "test-founder", identity: "test-founder-placeholder" }])
  assert.match(onMain(repo.bare, "_meta/desks.md"), /\| test-founder \| test-founder-placeholder \| desks\/test-founder \| acme\/team \| crew \| desks\/test-founder \|/u)
  assert.equal(onMain(repo.bare, "desks/test-founder/AGENTS.md"), onMain(repo.bare, "desks/_template/AGENTS.md").replaceAll("{{alias}}", "test-founder"))
  assert.ok(mainFiles(repo.bare).includes("desks/test-founder/_meta/friction.md"))
})

test("start a monorepo: its plugins/ folder is part of the shape, and the plugin is named and found", async () => {
  const repo = await teamRepo({ "README.md": "# Mono\n", "plugins/team/plugin.json": "{\"name\":\"team\"}\n", "notes/idea.md": "Placeholder idea\n" })
  const { gh } = fakeGh(repo.bare)
  const plan = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, now: NOW })
  assert.equal(plan.setup, "monorepo")
  assert.deepEqual(plan.outside, ["notes/"])
  assert.match(plan.message, /^Plan only: nothing was written\. Starting a monorepo crew adds 9 files\./u)
  const result = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, gh, wait: noWait, now: NOW, apply: true })
  assert.equal(result.state, "published", result.message)
  assert.match(result.message, /now a monorepo Crew workspace/u)
  assert.deepEqual(JSON.parse(onMain(repo.bare, "_meta/crew.json")), { schema_version: 1 })
  assert.match(onMain(repo.bare, "AGENTS.md"), /\*\*Team tooling\*\*: the team's plugin is in `plugins\/team\/`\./u)
  const status = await crewStatus({ repo: repo.clone })
  assert.equal(status.setup, "monorepo")
  assert.equal(status.tooling.install.copilot, "agency plugin install github:acme/team:plugins/team@main --engine copilot --cache-policy auto --cache-ttl 0")
})

test("start brings a clone that is behind up to date before writing", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  await pushFromElsewhere(repo, { "context/collection-gamma/notes.md": "Placeholder from a teammate\n" })
  const result = await startWorkspace(startCit(repo, { apply: true, gh: fakeGh(repo.bare).gh }))
  assert.equal(result.state, "published", result.message)
  assert.ok(mainFiles(repo.bare).includes("context/collection-gamma/notes.md"))
  assert.ok(mainFiles(repo.bare).includes("_meta/crew.json"))
})

test("start: a new repository gets Crew's shape and a plain front page", async () => {
  const repo = await teamRepo({ "README.md": "# Fresh\n", ".gitignore": "node_modules\n" })
  const { gh } = fakeGh(repo.bare, { repos: { "acme/crew-tooling": { "plugins/crew-tools/.claude-plugin/plugin.json": "{}" } } })
  const plan = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, team: "Placeholder Crew", now: NOW })
  assert.deepEqual(plan.changes.map((change) => change.path), ["AGENTS.md", "_meta/crew.json", "_meta/desks.md", "_shared/decisions/README.md", "_shared/landscape/README.md", "_shared/meetings/README.md", "desks/_template/AGENTS.md", "desks/_template/README.md", "desks/_template/_meta/friction.md"])
  assert.equal(plan.changes[0].change, "add")
  assert.deepEqual(plan.outside, [])
  const result = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, gh, wait: noWait, now: NOW, apply: true, tooling: { repo: "acme/crew-tooling", path: "plugins/crew-tools", plugin: "crew-tools" } })
  assert.equal(result.state, "published", result.message)
  assert.equal(onMain(repo.bare, "README.md"), "# Fresh\n", "an existing README is kept")
  assert.deepEqual(JSON.parse(onMain(repo.bare, "_meta/crew.json")), { schema_version: 1, tooling: { repo: "acme/crew-tooling", path: "plugins/crew-tools", plugin: "crew-tools" } })
  assert.match(onMain(repo.bare, "AGENTS.md"), /^# Agents in this workspace\n/u)
  assert.doesNotMatch(onMain(repo.bare, "AGENTS.md"), /Not yet in Crew's shape/u)
})

test("start on an empty GitHub repository: the first commit is pushed, since there is nothing to merge into yet", async () => {
  const repo = await teamRepo({})
  const result = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, team: "Placeholder Crew", apply: true, now: NOW })
  assert.equal(result.state, "published", result.message)
  assert.match(result.message, /first commit was pushed straight to main/u)
  assert.match(onMain(repo.bare, "README.md"), /^# Placeholder Crew\n/u)
  assert.ok(mainFiles(repo.bare).includes("_shared/landscape/README.md"))
})

test("start on a local repository with no origin: committed, and the push is left to the agent", async () => {
  const dir = await mkTempRoot("crew-start-local-")
  spawnSync("git", ["init", "-q", "-b", "main", dir])
  git(dir, ["config", "user.email", "m@example.com"])
  git(dir, ["config", "user.name", "M"])
  const result = await startWorkspace({ repo: dir, apply: true, now: NOW })
  assert.equal(result.state, "committed", result.message)
  assert.match(result.message, /no origin/u)
  assert.equal(git(dir, ["status", "--porcelain"]), "")
  assert.match(await fs.readFile(path.join(dir, "README.md"), "utf8"), new RegExp(`^# ${path.basename(dir)}\\n`, "u"))
  assert.equal((await crewStatus({ repo: dir })).state, "crew")
})

test("start refuses an ignored root AGENTS.md before writing, on the plan and on repeated applies", async () => {
  for (const name of ["AGENTS.md", "Agents.md"]) {
    const dir = await mkTempRoot("crew-start-ignored-")
    spawnSync("git", ["init", "-q", "-b", "main", dir])
    git(dir, ["config", "user.email", "m@example.com"])
    git(dir, ["config", "user.name", "M"])
    await fs.writeFile(path.join(dir, ".gitignore"), `/${name}\n`)
    git(dir, ["add", ".gitignore"])
    git(dir, ["commit", "-qm", "initial"])
    const original = Buffer.from([0x50, 0x00, 0xff, 0x0d, 0x0a])
    await fs.writeFile(path.join(dir, name), original)
    const before = await fs.readdir(dir)
    const head = git(dir, ["rev-parse", "HEAD"])
    for (const apply of [false, true, true]) {
      const result = await startWorkspace({ repo: dir, apply, now: NOW })
      assert.equal(result.state, "refused", result.message)
      assert.ok(result.message.includes(`${name} is ignored by Git`), result.message)
      assert.match(result.message, /Change the ignore rules.*Nothing was written/u)
      assert.deepEqual(await fs.readFile(path.join(dir, name)), original)
      assert.deepEqual(await fs.readdir(dir), before)
      assert.equal(git(dir, ["status", "--porcelain"]), "")
      assert.equal(git(dir, ["rev-parse", "HEAD"]), head)
    }
  }
})

test("start respects Git's tracked and absent root AGENTS.md ignore state", async () => {
  const dir = await mkTempRoot("crew-start-tracked-ignored-")
  spawnSync("git", ["init", "-q", "-b", "main", dir])
  git(dir, ["config", "user.email", "m@example.com"])
  git(dir, ["config", "user.name", "M"])
  await fs.writeFile(path.join(dir, ".gitignore"), "/AGENTS.md\n")
  await fs.writeFile(path.join(dir, "AGENTS.md"), "Shared instructions\n")
  git(dir, ["add", ".gitignore"])
  git(dir, ["add", "-f", "AGENTS.md"])
  git(dir, ["commit", "-qm", "initial"])
  const result = await startWorkspace({ repo: dir, apply: true, now: NOW })
  assert.equal(result.state, "committed", result.message)
  assert.match(await fs.readFile(path.join(dir, "AGENTS.md"), "utf8"), /^Shared instructions\n\n## Crew workspace\n/u)

  const absent = await mkTempRoot("crew-start-absent-ignored-")
  spawnSync("git", ["init", "-q", "-b", "main", absent])
  await fs.writeFile(path.join(absent, ".gitignore"), "/AGENTS.md\n")
  const refused = await startWorkspace({ repo: absent, apply: true, now: NOW })
  assert.equal(refused.state, "refused", refused.message)
  assert.match(refused.message, /AGENTS\.md is ignored by Git/u)
  await assert.rejects(fs.access(path.join(absent, "AGENTS.md")), { code: "ENOENT" })
})

test("start refuses when Git cannot check whether its files are ignored", async () => {
  const dir = await mkTempRoot("crew-start-ignore-error-")
  spawnSync("git", ["init", "-q", "-b", "main", dir])
  for (const [stderr, expected] of [["fatal: cannot read ignore rules\n", "fatal: cannot read ignore rules"], ["", "git check-ignore failed"]]) {
    const spawnGit = (cmd, args, options) => args.includes("check-ignore")
      ? { status: 2, stdout: "", stderr }
      : spawnSync(cmd, args, options)
    const result = await startWorkspace({ repo: dir, apply: true, spawnGit, now: NOW })
    assert.equal(result.state, "refused")
    assert.ok(result.message.includes(`Could not check whether Git ignores the files Crew adds (${expected})`), result.message)
    assert.deepEqual(await fs.readdir(dir), [".git"])
  }
})

test("start rechecks for an ignored AGENTS.md immediately before writing", async () => {
  const dir = await mkTempRoot("crew-start-ignore-appeared-")
  spawnSync("git", ["init", "-q", "-b", "main", dir])
  git(dir, ["config", "user.email", "m@example.com"])
  git(dir, ["config", "user.name", "M"])
  await fs.writeFile(path.join(dir, "README.md"), "# Team\n")
  git(dir, ["add", "README.md"])
  git(dir, ["commit", "-qm", "initial"])
  const original = Buffer.from("Personal instructions\n")
  let checks = 0
  const spawnGit = (cmd, args, options) => {
    if (args.includes("check-ignore") && ++checks === 2) {
      writeFileSync(path.join(dir, ".git", "info", "exclude"), "/AGENTS.md\n")
      writeFileSync(path.join(dir, "AGENTS.md"), original)
    }
    return spawnSync(cmd, args, options)
  }
  const head = git(dir, ["rev-parse", "HEAD"])
  const result = await startWorkspace({ repo: dir, apply: true, spawnGit, now: NOW })
  assert.equal(checks, 2)
  assert.equal(result.state, "failed")
  assert.equal(result.stage, "rebuild")
  assert.match(result.reason, /AGENTS\.md is ignored by Git/u)
  assert.deepEqual(await fs.readFile(path.join(dir, "AGENTS.md")), original)
  assert.deepEqual((await fs.readdir(dir)).sort(), [".git", "AGENTS.md", "README.md"])
  assert.equal(git(dir, ["rev-parse", "HEAD"]), head)
  assert.equal(git(dir, ["status", "--porcelain"]), "")
})

async function localRepo(files) {
  const dir = await mkTempRoot("crew-start-ignored-paths-")
  spawnSync("git", ["init", "-q", "-b", "main", dir])
  git(dir, ["config", "user.email", "m@example.com"])
  git(dir, ["config", "user.name", "M"])
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), content)
  }
  git(dir, ["add", "-Af"])
  git(dir, ["commit", "-qm", "initial"])
  return dir
}

test("start names every path Git ignores and writes nothing, however often it runs", async () => {
  const founder = { alias: "pat", identity: "pat_example" }
  const desk = (alias) => ["AGENTS.md", "README.md", "_meta/friction.md"].map((file) => `desks/${alias}/${file}`)
  for (const [rules, extra, named] of [
    ["_meta/\ndesks/\n", {}, ["_meta/crew.json", "_meta/desks.md", ...desk("_template")]],
    ["/desks/pat/\n", { founder }, desk("pat")],
    ["_shared/landscape/\n", {}, ["_shared/landscape/README.md"]],
  ]) {
    const dir = await localRepo({ ".gitignore": rules })
    for (const apply of [false, true, true]) {
      const result = await startWorkspace({ repo: dir, apply, now: NOW, ...extra })
      assert.equal(result.state, "refused", result.message)
      assert.ok(result.message.startsWith(`${named.join(", ")} ${named.length === 1 ? "is" : "are"} ignored by Git`), result.message)
      assert.match(result.message, /Nothing was written\.$/u)
      assert.deepEqual((await fs.readdir(dir)).sort(), [".git", ".gitignore"])
      assert.equal((await crewStatus({ repo: dir })).state, "not_crew")
    }
    await fs.writeFile(path.join(dir, ".gitignore"), "")
    git(dir, ["commit", "-qam", "allow Crew's folders"])
    assert.equal((await startWorkspace({ repo: dir, apply: true, now: NOW, ...extra })).state, "committed")
    assert.equal((await startWorkspace({ repo: dir, apply: true, now: NOW, ...extra })).state, "already_crew")
  }
})

test("files an older failed start left behind are not a Crew workspace, and start keeps them", async () => {
  const dir = await localRepo({ ".gitignore": "_meta/\ndesks/\n" })
  const left = path.join(dir, "desks", "_template", "AGENTS.md")
  await fs.mkdir(path.dirname(left), { recursive: true })
  await fs.writeFile(left, "left behind\n")
  assert.equal((await crewStatus({ repo: dir })).state, "not_crew")
  assert.match((await startWorkspace({ repo: dir, apply: true, now: NOW })).message, /^Move desks\/_template\/AGENTS\.md out of the way/u)
  await fs.writeFile(path.join(dir, ".gitignore"), "")
  git(dir, ["commit", "-qam", "allow Crew's folders"])
  const result = await startWorkspace({ repo: dir, apply: true, now: NOW })
  assert.equal(result.state, "refused")
  assert.match(result.message, /^Move desks\/_template\/AGENTS\.md out of the way/u)
  assert.equal(await fs.readFile(left, "utf8"), "left behind\n")
})

test("start checks the ignore rules it fetched, not only the ones the clone had", async () => {
  const repo = await teamRepo({ "README.md": "# Team\n" })
  await pushFromElsewhere(repo, { ".gitignore": "/_meta/\n" })
  const result = await startWorkspace({ ...startCit(repo), tooling: undefined, apply: true })
  assert.equal(result.state, "refused", result.message)
  assert.match(result.message, /^_meta\/crew\.json, _meta\/desks\.md are ignored by Git/u)
  assert.deepEqual((await fs.readdir(repo.clone)).sort(), [".git", ".gitignore", "README.md"])
  assert.deepEqual(branches(repo.bare), ["main"])
})

test("start in a clone behind GitHub uses the ignore rules GitHub has now", async () => {
  const start = (repo, extra) => startWorkspace({ ...startCit(repo), tooling: undefined, ...extra })
  const repo = await teamRepo({ "README.md": "# Team\n", ".gitignore": "/_meta/\n" })
  await pushFromElsewhere(repo, { ".gitignore": "" })
  const plan = await start(repo)
  assert.equal(plan.state, "refused")
  assert.match(plan.message, /^_meta\/crew\.json, _meta\/desks\.md are ignored by Git, so Crew cannot share them\. If the default branch may have newer ignore rules, run with --apply/u)
  assert.equal((await start(repo, { apply: true })).state, "published")

  const joined = await teamRepo({ "README.md": "# Team\n", ".gitignore": "/_meta/\n" })
  await pushFromElsewhere(joined, { ".gitignore": "", "_meta/desks.md": "| alias | identity |\n|---|---|\n| pat | pat_example |\n", "desks/pat/AGENTS.md": "x\n" })
  assert.equal((await start(joined, { apply: true })).state, "already_crew")

  const personal = await teamRepo({ "README.md": "# Team\n" })
  await fs.appendFile(path.join(personal.clone, ".git", "info", "exclude"), "/_meta/\n")
  const refused = await start(personal, { apply: true })
  assert.equal(refused.state, "refused")
  assert.match(refused.message, /^_meta\/crew\.json, _meta\/desks\.md are ignored by Git.*Nothing was written\.$/u)
  assert.deepEqual((await fs.readdir(personal.clone)).sort(), [".git", "README.md"])
  assert.deepEqual(branches(personal.bare), ["main"])
})

test("start never replaces a personal file Git ignores when it updates the clone", async () => {
  const start = (repo, extra) => startWorkspace({ ...startCit(repo), tooling: undefined, ...extra })
  const crew = { "_meta/desks.md": "| alias | identity |\n|---|---|\n| pat | pat_example |\n", "desks/pat/AGENTS.md": "x\n" }
  for (const theirs of [crew, {}]) {
    const repo = await teamRepo({ "README.md": "# Team\n", ".gitignore": "/AGENTS.md\n" })
    const notes = path.join(repo.clone, "AGENTS.md")
    await fs.writeFile(notes, "my notes\n")
    await pushFromElsewhere(repo, { ".gitignore": "", "AGENTS.md": "# Team agents\n", ...theirs })
    const plan = await start(repo)
    assert.match(plan.message, /^AGENTS\.md is ignored by Git/u)
    assert.doesNotMatch(plan.message, /\bpull\b/u)
    const result = await start(repo, { apply: true })
    assert.match(result.message, /Move AGENTS\.md out of the way/u)
    assert.equal(await fs.readFile(notes, "utf8"), "my notes\n")
    await fs.rename(notes, path.join(repo.base, "notes.md"))
    assert.equal((await start(repo, { apply: true })).state, theirs === crew ? "already_crew" : "published")
  }

  // A clone with no commit yet, where Git would not stop by itself.
  const repo = await teamRepo({ "README.md": "# Team\n", "AGENTS.md": "# Team agents\n" })
  const unborn = path.join(repo.base, "unborn")
  spawnSync("git", ["init", "-q", "-b", "main", unborn])
  git(unborn, ["remote", "add", "origin", "https://github.com/acme/team.git"])
  await fs.appendFile(path.join(unborn, ".git", "info", "exclude"), "/AGENTS.md\n")
  await fs.writeFile(path.join(unborn, "AGENTS.md"), "my notes\n")
  const refused = await start({ ...repo, clone: unborn }, { apply: true })
  assert.equal(refused.state, "refused", refused.message)
  assert.match(refused.message, /^Move AGENTS\.md out of the way/u)
  assert.equal(await fs.readFile(path.join(unborn, "AGENTS.md"), "utf8"), "my notes\n")
})

test("start names a personal file that updating the clone would replace, whatever shape it has, and keeps it", async () => {
  const nested = async (dir) => {
    await fs.mkdir(dir)
    git(dir, ["init", "-q"])
    git(dir, ["-c", "user.email=m@example.com", "-c", "user.name=M", "commit", "-q", "--allow-empty", "-m", "mine"])
  }
  const cases = [
    { theirs: "notes/a.md", mine: "notes", named: "notes" },
    { theirs: "notes", mine: "notes/mine.md", named: "notes/mine.md" },
    { theirs: "notes/a.md", repository: true, named: "notes/" },
    { theirs: "notes", submodule: true, mine: "notes", named: "notes" },
    { theirs: "notes", submodule: true, repository: true },
    { theirs: "notes", mine: "notes", same: true },
    ...(process.platform === "win32" ? [] : [{ theirs: "notes", link: true, named: "notes" }]),
  ]
  for (const { theirs, mine, named, repository, submodule, same, link } of cases) {
    for (const born of [true, false]) {
      const repo = await teamRepo({ "README.md": "# Team\n" })
      const other = await secondClone(repo)
      if (submodule) git(other, ["update-index", "--add", "--cacheinfo", `160000,${git(other, ["rev-parse", "HEAD"])},${theirs}`])
      else {
        await fs.mkdir(path.dirname(path.join(other, theirs)), { recursive: true })
        await fs.writeFile(path.join(other, theirs), "theirs\n")
        git(other, ["add", "-A"])
      }
      git(other, ["commit", "-qm", "teammate change"])
      git(other, ["push", "-q", "origin", "main"])

      const clone = born ? repo.clone : path.join(repo.base, "unborn")
      if (!born) {
        spawnSync("git", ["init", "-q", "-b", "main", clone])
        git(clone, ["config", "user.email", "m@example.com"])
        git(clone, ["config", "user.name", "M"])
        git(clone, ["remote", "add", "origin", "https://github.com/acme/team.git"])
      }
      await fs.appendFile(path.join(clone, ".git", "info", "exclude"), "/notes\n")
      if (submodule && repository) {
        // The submodule in place, at the commit the team recorded.
        spawnSync("git", ["clone", "-q", repo.bare, path.join(clone, "notes")])
        git(path.join(clone, "notes"), ["checkout", "-q", "HEAD~1"])
      } else if (repository) await nested(path.join(clone, "notes"))
      else if (link) await fs.symlink("nowhere", path.join(clone, "notes"))
      else {
        await fs.mkdir(path.dirname(path.join(clone, mine)), { recursive: true })
        await fs.writeFile(path.join(clone, mine), same ? "theirs\n" : "mine\n")
      }
      const start = () => startWorkspace({ ...startCit({ ...repo, clone }), tooling: undefined, apply: true })
      let result = await start()
      if (named === undefined && !born) {
        // The first run only brings the team's README.md, which the plan did not know of.
        assert.match(result.message, /README\.md appeared on the default branch meanwhile/u)
        result = await start()
      }
      const which = JSON.stringify({ theirs, mine, repository, submodule, link, born, message: result.message })
      if (named === undefined) assert.equal(result.state, "published", which)
      else {
        assert.equal(result.state, "refused", which)
        assert.ok(result.message.startsWith(`Move ${named} out of the way first: only this computer has what is there`), which)
      }
      if (repository) await fs.access(path.join(clone, "notes", ".git"))
      else if (link) assert.equal(await fs.readlink(path.join(clone, "notes")), "nowhere")
      else assert.equal(await fs.readFile(path.join(clone, mine), "utf8"), same ? "theirs\n" : "mine\n", which)
    }
  }
})

test("a start GitHub merged is in effect even when a personal file stops this clone's update", async () => {
  const repo = await teamRepo({ "README.md": "# Team\n" })
  await fs.appendFile(path.join(repo.clone, ".git", "info", "exclude"), "/notes.md\n")
  await fs.writeFile(path.join(repo.clone, "notes.md"), "mine\n")
  const fake = fakeGh(repo.bare)
  const gh = async (args, options) => {
    const answer = await fake.gh(args, options)
    if (args[0] === "pr" && args[1] === "merge") await pushFromElsewhere(repo, { "notes.md": "theirs\n" })
    return answer
  }
  const result = await startWorkspace({ ...startCit(repo), tooling: undefined, apply: true, gh })
  assert.equal(result.state, "published", result.message)
  assert.equal(result.confirmed, false)
  assert.match(result.message, /^Move notes\.md out of the way first: .* Then run the same command again to update this copy of the workspace\. Started: GitHub merged .* so the change is in effect\. Teammates/u)
  assert.ok(mainFiles(repo.bare).includes("_meta/crew.json"))
  const again = () => startWorkspace({ ...startCit(repo), tooling: undefined, apply: true })
  assert.equal((await again()).state, "refused")
  assert.equal(await fs.readFile(path.join(repo.clone, "notes.md"), "utf8"), "mine\n")
  await fs.rename(path.join(repo.clone, "notes.md"), path.join(repo.base, "notes.md"))
  assert.equal((await again()).state, "already_crew")
  assert.equal(await fs.readFile(path.join(repo.clone, "notes.md"), "utf8"), "theirs\n")
})

test("start protects a personal file whose name has an accent or starts with a space, and lets an identical link be", async () => {
  const composed = "r\u00e9sum\u00e9.md"
  const cases = [[" todo.md", " todo.md"], [composed, composed.normalize("NFD")], [composed.normalize("NFD"), composed]]
  for (const [mine, theirs] of cases) {
    const repo = await teamRepo({ "README.md": "# Team\n" })
    // What Git sets on a Mac, whose disk takes both spellings of an accent as one name.
    git(repo.clone, ["config", "core.precomposeunicode", "true"])
    await fs.appendFile(path.join(repo.clone, ".git", "info", "exclude"), "*.md\n")
    await fs.writeFile(path.join(repo.clone, mine), "mine\n")
    await pushFromElsewhere(repo, { [theirs]: "theirs\n" })
    const result = await startWorkspace({ ...startCit(repo), tooling: undefined, apply: true })
    assert.equal(result.state, "refused", JSON.stringify([mine, theirs, result.message]))
    assert.match(result.message, /only this computer has what is there/u)
    assert.equal(await fs.readFile(path.join(repo.clone, mine), "utf8"), "mine\n")
  }
})

test("start updates a clone that already has the link the team committed", { skip: process.platform === "win32" && "needs links" }, async () => {
  const repo = await teamRepo({ "README.md": "# Team\n" })
  await fs.appendFile(path.join(repo.clone, ".git", "info", "exclude"), "/notes\n")
  await fs.symlink("README.md", path.join(repo.clone, "notes"))
  const other = await secondClone(repo)
  await fs.symlink("README.md", path.join(other, "notes"))
  git(other, ["add", "-A"])
  git(other, ["commit", "-qm", "link"])
  git(other, ["push", "-q", "origin", "main"])
  const result = await startWorkspace({ ...startCit(repo), tooling: undefined, apply: true })
  assert.equal(result.state, "published", result.message)
})

test("start names a link or submodule that lacks the shared folders a teammate needs", async () => {
  const lacking = [{ submodule: { "a.md": "x\n" } }]
  if (process.platform !== "win32") lacking.push({ target: "docs" }, { target: "private" }, { target: "../elsewhere" }, { target: path.join(path.sep, "elsewhere") }, { target: "_shared" })
  for (const { target, submodule } of lacking) {
    const dir = await localRepo({ ".gitignore": "/private/\n", "docs/landscape/a.md": "x\n" })
    for (const name of ["landscape", "decisions", "meetings"]) await fs.mkdir(path.join(dir, "private", name), { recursive: true })
    if (submodule) await addSubmodule(dir, "_shared", submodule)
    else await fs.symlink(target, path.join(dir, "_shared"))
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-qm", "shared elsewhere"])
    const before = git(dir, ["rev-parse", "HEAD"])
    const result = await startWorkspace({ repo: dir, apply: true, now: NOW })
    assert.equal(result.state, "refused", JSON.stringify([target, result.message]))
    assert.match(result.message, /^Move _shared out of the way .* once _shared\/landscape\/, _shared\/decisions\/, _shared\/meetings\/ are committed where it leads/u)
    assert.equal(git(dir, ["rev-parse", "HEAD"]), before)
  }
})

test("start keeps shared folders a submodule holds, or one of them that is a submodule", async () => {
  for (const [at, files] of [["_shared", { "landscape/a.md": "x\n", "decisions/a.md": "x\n", "meetings/a.md": "x\n" }], ["_shared/decisions", { "a.md": "x\n" }]]) {
    const dir = await localRepo({ "README.md": "# Team\n" })
    await addSubmodule(dir, at, files)
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-qm", "submodule"])
    const result = await startWorkspace({ repo: dir, apply: true, now: NOW })
    assert.equal(result.state, "committed", result.message)
    assert.equal(git(dir, ["ls-files", at]), at)
  }
})

test("start counts a shared folder that a sparse checkout leaves out", { skip: process.platform === "win32" && "needs links" }, async () => {
  const dir = await localRepo({ "docs/a.md": "x\n", "_shared/landscape/a.md": "x\n", "_shared/meetings/a.md": "x\n" })
  await fs.symlink("../docs", path.join(dir, "_shared", "decisions"))
  git(dir, ["add", "-A"])
  git(dir, ["commit", "-qm", "link"])
  git(dir, ["sparse-checkout", "set", "_shared"])
  const plan = await startWorkspace({ repo: dir, now: NOW })
  assert.equal(plan.state, "plan", plan.message)
  assert.deepEqual(plan.changes.filter((change) => change.path.startsWith("_shared/")), [])
})

test("start names a file that sits where a shared folder has to be", async () => {
  const dir = await localRepo({ _shared: "a file\n" })
  for (const apply of [false, true]) {
    const result = await startWorkspace({ repo: dir, apply, now: NOW })
    assert.equal(result.state, "refused", result.message)
    assert.match(result.message, /^Move _shared out of the way/u)
  }
})

test("start doesn't count a committed link to a folder Git ignores as shared", { skip: process.platform === "win32" && "needs links" }, async () => {
  const dir = await localRepo({ ".gitignore": "/private/\n" })
  await fs.mkdir(path.join(dir, "private"))
  await fs.writeFile(path.join(dir, "private", "a.md"), "mine\n")
  await fs.mkdir(path.join(dir, "_shared"))
  await fs.symlink("../private", path.join(dir, "_shared", "decisions"))
  git(dir, ["add", "-A"])
  git(dir, ["commit", "-qm", "link"])
  const result = await startWorkspace({ repo: dir, apply: true, now: NOW })
  assert.equal(result.state, "refused", result.message)
  assert.match(result.message, /^Move _shared\/decisions out of the way/u)
  assert.deepEqual(await fs.readdir(path.join(dir, "private")), ["a.md"])
})

test("start keeps a shared folder the team committed as a link", { skip: process.platform === "win32" && "needs links" }, async () => {
  for (const [link, target] of [["_shared/decisions", "../docs"], ["_shared", "docs"]]) {
    const dir = await localRepo({ "docs/note.md": "x\n", "docs/landscape/a.md": "x\n", "docs/decisions/a.md": "x\n", "docs/meetings/a.md": "x\n" })
    await fs.mkdir(path.dirname(path.join(dir, link)), { recursive: true })
    await fs.symlink(target, path.join(dir, link))
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-qm", "link"])
    const result = await startWorkspace({ repo: dir, apply: true, now: NOW })
    assert.equal(result.state, "committed", result.message)
    assert.equal(await fs.readlink(path.join(dir, link)), target)
    assert.equal(git(dir, ["ls-files", "docs"]).split("\n").length, 4)
  }
})

test("a start preview that cannot check the ignore rules says only that", async () => {
  const repo = await teamRepo({ "README.md": "# Team\n" })
  const spawnGit = (cmd, args, options) => (args.includes("check-ignore") ? { status: 128, stdout: "", stderr: "fatal: broken" } : repo.spawnGit(cmd, args, options))
  assert.match((await startWorkspace({ ...startCit(repo), tooling: undefined, spawnGit })).message, /^Could not check whether Git ignores the files Crew adds \(fatal: broken\)/u)
})

test("start names an ignored _shared/ folder that is only on disk, and leaves a committed one alone", async () => {
  const dir = await localRepo({ ".gitignore": "/_shared/\n" })
  const notes = ["landscape", "decisions", "meetings"].map((name) => path.join(dir, "_shared", name, "notes.md"))
  for (const file of notes) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, "mine\n")
  }
  for (const apply of [false, true]) {
    const result = await startWorkspace({ repo: dir, apply, now: NOW })
    assert.equal(result.state, "refused", result.message)
    assert.match(result.message, /^_shared\/decisions\/README\.md, _shared\/landscape\/README\.md, _shared\/meetings\/README\.md are ignored by Git/u)
    assert.deepEqual((await fs.readdir(dir)).sort(), [".git", ".gitignore", "_shared"])
  }
  git(dir, ["add", "-f", "_shared"])
  git(dir, ["commit", "-qm", "share the notes"])
  assert.equal((await startWorkspace({ repo: dir, apply: true, now: NOW })).state, "committed")
  assert.equal(git(dir, ["ls-files", "_shared"]), "_shared/decisions/notes.md\n_shared/landscape/notes.md\n_shared/meetings/notes.md")
})

test("start refuses what it cannot honor before writing anything, and never overwrites a file", async () => {
  const repo = await teamRepo({ ...CIT_SHAPED, "_shared/decisions/README.md": "Existing decisions index\n", "_shared/landscape/notes.md": "Existing facts\n", "_shared/meetings/README.md": "Existing meetings index\n" })
  const cases = [
    [{ tooling: { repo: "not a repo" } }, /tooling\.repo: "not a repo" is not owner\/name/u],
    [{ founder: { alias: "Bad Alias", identity: "x" } }, /"Bad Alias" is not a valid alias/u],
    [{ founder: { alias: "ok", identity: "a|b" } }, /Pass a valid identity/u],
  ]
  for (const [extra, reason] of cases) {
    const result = await startWorkspace(startCit(repo, { apply: true, ...extra }))
    assert.equal(result.state, "refused", JSON.stringify(extra))
    assert.match(result.message, reason)
  }
  // Existing _shared/decisions/, _shared/landscape/ and _shared/meetings/ folders are kept as they are: nothing is added to them.
  const kept = await startWorkspace(startCit(repo))
  assert.equal(kept.changes.some((change) => change.path.startsWith("_shared/")), false)
  const applied = await startWorkspace(startCit(repo, { apply: true, gh: fakeGh(repo.bare).gh }))
  assert.equal(applied.state, "published", applied.message)
  assert.equal(onMain(repo.bare, "_shared/meetings/README.md"), "Existing meetings index\n")
  // Running start again is idempotent and leaves the existing _shared/meetings/README.md untouched.
  const rerun = await startWorkspace(startCit(repo, { apply: true, gh: fakeGh(repo.bare).gh }))
  assert.equal(rerun.state, "already_crew")
  assert.equal(onMain(repo.bare, "_shared/meetings/README.md"), "Existing meetings index\n")
  const taken = await teamRepo({ ...CIT_SHAPED, "_meta/crew.json": "{\"note\":\"someone else's\"}\n" })
  const refused = await startWorkspace(startCit(taken, { apply: true }))
  assert.equal(refused.state, "refused")
  assert.match(refused.message, /Move _meta\/crew\.json out of the way and run start again: it already exists, and starting a crew never overwrites a file/u)
  const registry = await teamRepo({ ...CIT_SHAPED, "_meta/desks.md": "# Routing\n\n| desk | path |\n|---|---|\n| a | b |\n" })
  assert.match((await startWorkspace(startCit(registry, { apply: true }))).message, /Move _meta\/desks\.md out of the way.*already exists/u)
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
})

test("apply refuses a checkout it cannot safely write: dirty, off the default branch, or ahead of origin", async () => {
  const dirty = await teamRepo(CIT_SHAPED)
  await fs.writeFile(path.join(dirty.clone, "scratch.txt"), "x")
  assert.match((await startWorkspace(startCit(dirty, { apply: true }))).message, /has uncommitted changes/u)
  const side = await teamRepo(CIT_SHAPED)
  git(side.clone, ["switch", "-q", "-c", "topic"])
  assert.match((await startWorkspace(startCit(side, { apply: true }))).message, /is on topic, not the default branch main/u)
  const ahead = await teamRepo(CIT_SHAPED)
  git(ahead.clone, ["commit", "-q", "--allow-empty", "-m", "local only"])
  assert.match((await startWorkspace(startCit(ahead, { apply: true }))).message, /has commits that are not on origin\/main/u)
  const offline = await teamRepo(CIT_SHAPED)
  const result = await startWorkspace(startCit(offline, { apply: true, spawnGit: toBare(path.join(offline.base, "missing.git")) }))
  assert.equal(result.state, "failed")
  assert.equal(result.stage, "fetch")
  assert.equal(git(offline.clone, ["status", "--porcelain"]), "")
})

test("a pull request that cannot merge stays open with its branch, and the clone goes back to main", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const { gh } = fakeGh(repo.bare, { merge: () => ({ code: 1, stderr: "Protected branch: review required" }), view: () => ({ code: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED" }) }) })
  const result = await startWorkspace(startCit(repo, { apply: true, gh }))
  assert.equal(result.state, "pr_open")
  assert.equal(result.branch, "crew/start-mjuohs00")
  assert.equal(result.reason, "BLOCKED")
  assert.equal(result.message, "Run the same command again to retry the merge, or merge the pull request https://github.com/acme/team/pull/12 yourself. Not in effect yet: the pull request https://github.com/acme/team/pull/12 is open on branch crew/start-mjuohs00 and has not merged: GitHub's rules for main block merging it (a required review, a required check or a merge restriction). Someone allowed to merge into main merges it; for Crew's writes to land at once, the team lets its members merge Crew's crew/ pull requests. GitHub said: Protected branch: review required. Running the same command again reuses this pull request and tries to merge it again; it never opens a second one.")
  assert.ok(branches(repo.bare).includes("crew/start-mjuohs00"))
  assert.equal(git(repo.clone, ["rev-parse", "--abbrev-ref", "HEAD"]), "main")
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
})

test("a merge that only queues the pull request is reported as queued, not merged", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const { gh } = fakeGh(repo.bare, { merge: () => ({ code: 0 }), view: () => ({ code: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }) }) })
  const result = await startWorkspace(startCit(repo, { apply: true, gh }))
  assert.equal(result.state, "pr_open")
  assert.match(result.message, /it is queued to merge/u)
})

test("a conflict rebuilds the branch on the new main and merges; GitHub still working out mergeability is a wait", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  let views = 0
  const { gh, state } = fakeGh(repo.bare, {
    view: (current) => {
      views += 1
      if (current.merged) return { code: 0, stdout: JSON.stringify({ state: "MERGED", mergeCommit: { oid: bareGit(repo.bare, ["rev-parse", "main"]) } }) }
      return { code: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: views === 1 ? "UNKNOWN" : "CONFLICTING", mergeStateStatus: "DIRTY" }) }
    },
  })
  // A teammate adds to the end of AGENTS.md after the branch is pushed, where the start appends too: a real conflict.
  let created = false
  const racing = async (args) => {
    const answer = await gh(args)
    if (args[1] === "create" && !created) {
      created = true
      await pushFromElsewhere(repo, { "AGENTS.md": `${CIT_SHAPED["AGENTS.md"]}\nA teammate's placeholder line.\n` })
    }
    return answer
  }
  const result = await startWorkspace(startCit(repo, { apply: true, gh: racing }))
  assert.equal(result.state, "published", result.message)
  assert.ok(state.merges >= 2)
  assert.match(onMain(repo.bare, "AGENTS.md"), /A teammate's placeholder line\.\n\n## Crew workspace\n/u)
  assert.ok(mainFiles(repo.bare).includes("_meta/crew.json"))
})

test("a pull request that cannot be opened is a failure, and its pushed branch is removed", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const { gh } = fakeGh(repo.bare, { create: { code: 1 } })
  const result = await startWorkspace(startCit(repo, { apply: true, gh }))
  assert.equal(result.state, "failed")
  assert.equal(result.stage, "pull_request")
  assert.match(result.message, /^Fix what the parentheses name, then run the same command again\. Not in effect: the shared write stopped at pull_request \(could not open the pull request: GraphQL: no permission\)\./u)
  assert.deepEqual(branches(repo.bare), ["main"])
  assert.equal(git(repo.clone, ["rev-parse", "--abbrev-ref", "HEAD"]), "main")
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
})

test("a pull request route needs an origin on GitHub", async () => {
  const repo = await teamRepo(CIT_SHAPED, { origin: "https://gitlab.example.com/acme/team.git" })
  const spawnGit = (cmd, args, options) => spawnSync(cmd, args, { ...options, env: { ...(options.env ?? process.env), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${repo.bare}.insteadOf`, GIT_CONFIG_VALUE_0: "https://gitlab.example.com/acme/team.git" } })
  const result = await startWorkspace(startCit(repo, { apply: true, spawnGit }))
  assert.equal(result.state, "failed")
  assert.equal(result.stage, "pull_request")
  assert.match(result.message, /origin is not on GitHub/u)
})

test("a commit the repository's hooks refuse is reported, and the clone is put back", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  await fs.writeFile(path.join(repo.clone, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho 'policy says no' >&2\nexit 1\n", { mode: 0o755 })
  const result = await startWorkspace(startCit(repo, { apply: true, gh: fakeGh(repo.bare).gh }))
  assert.equal(result.state, "failed")
  assert.equal(result.stage, "commit")
  assert.match(result.message, /policy says no/u)
  assert.equal(git(repo.clone, ["rev-parse", "--abbrev-ref", "HEAD"]), "main")
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
})

test("a folder that is not a Git clone says not_git", async () => {
  const dir = await mkTempRoot("crew-setup-plain-")
  const result = await startWorkspace({ repo: dir })
  assert.equal(result.state, "not_git")
  assert.match(result.message, /is not a Git clone/u)
})

test("a dual-repo start checks the tooling repository and says plainly what to create when something is missing", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const plan = (gh, tooling = TOOLING) => startWorkspace(startCit(repo, { gh, tooling }))
  const missing = await plan(fakeGh(repo.bare, { hidden: ["acme/team-tooling"] }).gh)
  assert.equal(missing.state, "refused")
  assert.match(missing.message, /^the tooling repository acme\/team-tooling does not exist, or no signed-in gh account can see it\. Create it on GitHub first \(private is fine, with read access for the whole team\)/u)
  const empty = await plan(fakeGh(repo.bare, { repos: {} }).gh)
  assert.match(empty.message, /acme\/team-tooling has no plugin at plugins\/team\/ on main: add plugins\/team\/plugin\.json \(for Copilot through Agency\) and plugins\/team\/\.claude-plugin\/plugin\.json \(for Claude Code\) there/u)
  // A stub, with no plugin declared yet, needs only the repository.
  assert.equal((await plan(fakeGh(repo.bare, { repos: {} }).gh, { repo: "acme/team-tooling" })).state, "plan")
  // A declared marketplace must be the repository's own, listing the plugin.
  const withMarket = { ...TOOLING, marketplace: "acme-team" }
  const market = (text) => fakeGh(repo.bare, { repos: { "acme/team-tooling": { "plugins/team/plugin.json": "{}", ...(text === undefined ? {} : { ".claude-plugin/marketplace.json": text }) } } }).gh
  for (const text of [undefined, "not json", JSON.stringify({ name: "other", plugins: [{ name: "team" }] }), JSON.stringify({ name: "acme-team", plugins: [{ name: "else" }] })]) {
    const refused = await plan(market(text), withMarket)
    assert.equal(refused.state, "refused", String(text))
    assert.match(refused.message, /has no \.claude-plugin\/marketplace\.json on main named acme-team that lists the plugin team: add one, or leave out --tooling-marketplace/u)
  }
  const ok = await plan(market(JSON.stringify({ name: "acme-team", plugins: [{ name: "team", source: "./plugins/team" }] })), withMarket)
  assert.equal(ok.state, "plan", ok.message)
  // An answer from the contents API that is not JSON, or not a file, counts as missing.
  const garbled = fakeGh(repo.bare)
  const odd = await plan(async (args, options) => (args[0] === "api" && args.at(-1).includes("/contents/") ? { code: 0, stdout: args.at(-1).includes(".claude-plugin") ? "{\"type\":\"dir\"}" : "not json", stderr: "" } : garbled.gh(args, options)))
  assert.match(odd.message, /acme\/team-tooling has no plugin at plugins\/team\//u)
  // A tooling repository that is itself the plugin, with no --tooling-path, holds the manifest at its root.
  const atRoot = { repo: "acme/team-tooling", plugin: "team" }
  assert.equal((await plan(fakeGh(repo.bare, { repos: { "acme/team-tooling": { ".claude-plugin/plugin.json": "{}" } } }).gh, atRoot)).state, "plan")
  const noRoot = await plan(fakeGh(repo.bare).gh, atRoot)
  assert.match(noRoot.message, /acme\/team-tooling has no plugin at its root on main: add plugin\.json \(for Copilot through Agency\) and \.claude-plugin\/plugin\.json \(for Claude Code\) there/u)
  // gh that cannot be asked at all is named, not mistaken for a missing repository.
  const noGh = await startWorkspace(startCit(repo, { gh: async () => ({ code: null, stdout: "", stderr: "", spawnError: "ENOENT" }) }))
  assert.match(noGh.message, /could not check the tooling repository acme\/team-tooling \(gh is not installed or could not start\)/u)
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
})

test("start signs in as the signed-in account that can push to the workspace, never simply the active one", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  // The active account can only read the workspace; the second one, an Enterprise Managed Users login, can push.
  const fake = fakeGh(repo.bare, { accounts: ["reader", "pat_example"], canPush: (account) => account === "pat_example" })
  const result = await startWorkspace(startCit(repo, { apply: true, gh: fake.gh }))
  assert.equal(result.state, "published", result.message)
  assert.equal(result.account, "pat_example")
  // Every pull request call carries that account's token.
  fake.calls.forEach((args, index) => {
    if (args[0] === "pr") assert.equal(fake.tokens[index], "tok-pat_example", args.join(" "))
  })
  const none = await teamRepo(CIT_SHAPED)
  const attempt = (options) => startWorkspace(startCit(none, { apply: true, gh: fakeGh(none.bare, options).gh }))
  const readOnly = await attempt({ canPush: () => false })
  assert.equal(readOnly.state, "failed")
  assert.equal(readOnly.stage, "account")
  assert.match(readOnly.message, /no signed-in GitHub account can push to acme\/team \(none of them has write access to it\)\. Sign in to gh as an account with write access to it \(gh auth login\), then run this again/u)
  // A token gh cannot give is named, for the tooling check and for the workspace.
  const expired = await attempt({ token: () => null })
  assert.match(expired.message, /could not check the tooling repository acme\/team-tooling \(its token failed; sign it in again with gh auth login\)/u)
  const lostWriter = await attempt({ accounts: ["tester", "writer"], token: (account) => (account === "writer" ? null : "tok"), canPush: () => false })
  assert.match(lostWriter.message, /can push to acme\/team \(its token failed; sign it in again with gh auth login\)/u)
  // No account signed in, gh that cannot start, and GitHub that cannot be reached are each named.
  assert.match((await attempt({ accounts: [] })).message, /could not check the tooling repository acme\/team-tooling \(no gh account is signed in\)/u)
  const offline = fakeGh(none.bare)
  const unreachable = await startWorkspace(startCit(none, { apply: true, gh: async (args, options) => (args[0] === "api" ? { code: 1, stdout: "", stderr: "error connecting to api.github.com" } : offline.gh(args, options)) }))
  assert.match(unreachable.message, /\(GitHub could not be asked: error connecting to api\.github\.com\)/u)
  const silent = await startWorkspace(startCit(none, { apply: true, gh: async (args, options) => (args[0] === "api" ? { code: 1, stdout: "", stderr: "" } : offline.gh(args, options)) }))
  assert.match(silent.message, /\(GitHub could not be asked: no answer\)/u)
  assert.equal(git(none.clone, ["status", "--porcelain"]), "")
})

test("a monorepo with several plugins: start names none of them unless told which is the team's", async () => {
  const files = { "README.md": "# Mono\n", "plugins/alpha-helpers/plugin.json": "{}", "plugins/team/plugin.json": "{}" }
  const repo = await teamRepo(files)
  const refused = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, now: NOW })
  assert.equal(refused.state, "refused")
  assert.match(refused.message, /Name the team's plugin with --tooling-path plugins\/<name> --tooling-plugin <name>: this repository has several plugins in plugins\/ \(alpha-helpers, team\)/u)
  const result = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, wait: noWait, now: NOW, apply: true, tooling: { path: "plugins/team", plugin: "team" } })
  assert.equal(result.state, "published", result.message)
  assert.deepEqual(JSON.parse(onMain(repo.bare, "_meta/crew.json")), { schema_version: 1, tooling: { path: "plugins/team", plugin: "team" } })
  assert.equal((await crewStatus({ repo: repo.clone })).tooling.plugin, "team")
  // A named monorepo plugin must be there.
  const absent = await teamRepo({ "README.md": "# Mono\n" })
  const named = await startWorkspace({ repo: absent.clone, spawnGit: absent.spawnGit, now: NOW, tooling: { path: "plugins/team", plugin: "team" } })
  assert.match(named.message, /Add the plugin there first, or correct --tooling-path: plugins\/team\/ in this repository has no plugin\.json or \.claude-plugin\/plugin\.json/u)
})
