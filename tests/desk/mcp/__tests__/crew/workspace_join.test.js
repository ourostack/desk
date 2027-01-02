// crew.js join: a new teammate's desk is copied from the template and pushed first, as their own desk, then their
// roster row lands through a pull request merged at once. The result says how to install the team's plugin, from the
// tooling repository (dual-repo) or from the workspace's own plugins/ (monorepo). A returning identity is recognized and
// nothing is written; a repository that is not a Crew workspace yet gets the plain message pointing to start-crew.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { appendFileSync, mkdirSync, promises as fs } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { removeTree } from "../_remove_tree.js"
import { CIT_SHAPED, PR, bareGit, branches, fakeGh, git, mainFiles, noWait, onMain, pushFromElsewhere, secondClone, startedTeamRepo, teamRepo } from "./_fixtures.js"
import { crewStatus, joinWorkspace } from "../../../../../plugins/desk/mcp/src/crew/workspace.js"
import { readCrewRoster } from "../../../../../plugins/desk/mcp/src/desk/crew-roster.js"

const NOW = () => 1767225600000

// The new member works from their own fresh clone.
function memberClone(repo) {
  const clone = path.join(repo.base, "member")
  spawnSync("git", ["clone", "-q", repo.bare, clone])
  git(clone, ["config", "user.email", "new@example.com"])
  git(clone, ["config", "user.name", "New Member"])
  git(clone, ["remote", "set-url", "origin", "https://github.com/acme/team.git"])
  return { ...repo, clone }
}

// A CIT-shaped repository started as a dual-repo workspace with a placeholder founder, as the end-to-end run leaves it.
async function adopted({ tooling = { repo: "acme/team-tooling" } } = {}) {
  return memberClone(await startedTeamRepo(tooling))
}

const join = (repo, extra = {}) => ({ repo: repo.clone, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, identity: "newbie_example", alias: "newbie", wait: noWait, now: NOW, ...extra })

test("a new member: the plan names the desk and the roster row and writes nothing", async () => {
  const repo = await adopted()
  const plan = await joinWorkspace(join(repo))
  assert.equal(plan.state, "plan")
  assert.equal(plan.desk, "desks/newbie")
  assert.deepEqual(plan.files, ["desks/newbie/AGENTS.md", "desks/newbie/README.md", "desks/newbie/_meta/friction.md"])
  assert.equal(plan.row, "| newbie | newbie_example | desks/newbie | acme/team | crew | desks/newbie |")
  assert.match(plan.message, /^Plan only: nothing was written\. Joining adds desks\/newbie\/ \(3 files\) and then the roster row for newbie_example\./u)
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
})

test("a new member joins: own desk pushed first, then the roster row merged; tooling is pointed to", async () => {
  const repo = await adopted()
  const { gh, calls } = fakeGh(repo.bare)
  const result = await joinWorkspace(join(repo, { apply: true, gh }))
  assert.equal(result.state, "joined", result.message)
  assert.equal(result.alias, "newbie")
  assert.equal(result.pr, PR)
  assert.match(result.message, /^Joined: newbie_example is on the roster as newbie, with an own desk at desks\/newbie\/\./u)
  assert.match(result.message, /The team's tooling repository acme\/team-tooling declares no plugin yet, so there is nothing to install\./u)
  assert.deepEqual(readCrewRoster(repo.clone).map((row) => row.alias), ["test-founder", "newbie"])
  assert.equal(onMain(repo.bare, "desks/newbie/AGENTS.md"), onMain(repo.bare, "desks/_template/AGENTS.md").replaceAll("{{alias}}", "newbie"))
  // The desk commit is on main before the roster commit: the row never points at a missing desk.
  const log = bareGit(repo.bare, ["log", "--format=%s", "-n", "2", "main"]).split("\n")
  assert.deepEqual(log, ["Crew: add newbie to the roster (#12)", "Crew: add newbie's desk"])
  // Only the roster row went through the pull request.
  const created = calls.find((args) => args[0] === "pr" && args[1] === "create")
  assert.equal(created[created.indexOf("--head") + 1], "crew/join-newbie-mjuohs00")
  assert.deepEqual(branches(repo.bare), ["main"])
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
  // Joining again is recognized as a returning member.
  const again = await joinWorkspace(join(repo, { apply: true, gh }))
  assert.equal(again.state, "member")
  assert.equal(again.alias, "newbie")
  assert.match(again.message, /^newbie_example is already on the roster as newbie; nothing to add\./u)
})

test("a join whose new desk Git ignores names its files and leaves none behind, so it works once the rules allow it", async () => {
  const repo = await adopted()
  await pushFromElsewhere(repo, { ".gitignore": "/desks/newbie/\n" })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await joinWorkspace(join(repo, { apply: true }))
    assert.equal(result.state, "refused", result.message)
    assert.match(result.message, /^desks\/newbie\/AGENTS\.md, desks\/newbie\/README\.md, desks\/newbie\/_meta\/friction\.md are ignored by Git/u)
    await assert.rejects(fs.access(path.join(repo.clone, "desks", "newbie")), { code: "ENOENT" })
  }
  await pushFromElsewhere(repo, { ".gitignore": "" })
  assert.equal((await joinWorkspace(join(repo, { apply: true }))).state, "joined")
})

test("a join preview names a new desk Git ignores and doesn't promise the apply", async () => {
  const repo = await adopted()
  await fs.appendFile(path.join(repo.clone, ".git", "info", "exclude"), "/desks/newbie/\n")
  const plan = await joinWorkspace(join(repo))
  assert.equal(plan.state, "refused")
  assert.match(plan.message, /^desks\/newbie\/AGENTS\.md, .* are ignored by Git.*run with --apply/u)
  git(repo.clone, ["remote", "remove", "origin"])
  const offline = await joinWorkspace(join(repo))
  assert.equal(offline.state, "refused")
  assert.match(offline.message, /ignored by Git/u)
  assert.doesNotMatch(offline.message, /run with --apply/u)
})

test("a join copies the committed template, not an ignored file beside it", async () => {
  const repo = await adopted()
  await fs.appendFile(path.join(repo.clone, ".git", "info", "exclude"), ".DS_Store\n")
  await fs.writeFile(path.join(repo.clone, "desks", "_template", ".DS_Store"), "junk")
  const files = ["desks/newbie/AGENTS.md", "desks/newbie/README.md", "desks/newbie/_meta/friction.md"]
  assert.deepEqual((await joinWorkspace(join(repo))).files, files)
  assert.equal((await joinWorkspace(join(repo, { apply: true }))).state, "joined")
  assert.deepEqual(mainFiles(repo.bare).filter((file) => file.startsWith("desks/newbie/")), files)
})

test("a join checks the roster's path before it pushes the desk", async () => {
  const repo = await teamRepo({ ".gitignore": "/_meta/\n", "desks/_template/AGENTS.md": "# {{alias}}\n" })
  const before = bareGit(repo.bare, ["rev-parse", "main"])
  const result = await joinWorkspace(join(repo, { apply: true }))
  assert.equal(result.state, "refused", result.message)
  assert.match(result.message, /^_meta\/desks\.md is ignored by Git/u)
  assert.equal(bareGit(repo.bare, ["rev-parse", "main"]), before)
})

test("a template's own ignore rules can exclude or allow a new desk file before it is written", async () => {
  for (const allow of [false, true]) {
    const repo = await adopted()
    await fs.writeFile(path.join(repo.clone, ".gitignore"), allow ? "/desks/newbie/README.md\n" : "")
    await fs.writeFile(path.join(repo.clone, "desks/_template/.gitignore"), allow ? "!README.md\n" : "README.md\n")
    git(repo.clone, ["add", "-A"])
    git(repo.clone, ["commit", "-qm", "template rules"])
    git(repo.clone, ["push", "-q", repo.bare, "main"])
    for (const apply of allow ? [false, true] : [false, true, true]) {
      const result = await joinWorkspace(join(repo, { apply }))
      assert.equal(result.state, allow ? (apply ? "joined" : "plan") : "refused", result.message)
      if (!allow) {
        assert.match(result.message, /desks\/newbie\/README\.md is ignored/u)
        await assert.rejects(fs.access(path.join(repo.clone, "desks/newbie")), { code: "ENOENT" })
      }
    }
    assert.equal(mainFiles(repo.bare).includes("desks/newbie/README.md"), allow)
  }
})

test("a join in a partial checkout without the template says how to get it", async () => {
  const repo = await adopted()
  git(repo.clone, ["sparse-checkout", "set", "_meta", "desks/test-founder"])
  let advised
  for (const apply of [false, true]) {
    const result = await joinWorkspace(join(repo, { apply }))
    assert.equal(result.state, "refused")
    advised = /Run git (sparse-checkout disable)/u.exec(result.message)?.[1]
    assert.equal(advised, "sparse-checkout disable", result.message)
  }
  git(repo.clone, advised.split(" "))
  assert.equal((await joinWorkspace(join(repo, { apply: true }))).state, "joined")
})

test("a join in a full clone uses a template file Git was told to skip, and says how to get one that is gone", async () => {
  const repo = await adopted()
  const file = "desks/_template/AGENTS.md"
  git(repo.clone, ["update-index", "--skip-worktree", file])
  assert.equal((await joinWorkspace(join(repo))).state, "plan")
  await fs.rm(path.join(repo.clone, file))
  let advised
  for (const apply of [false, true]) {
    const result = await joinWorkspace(join(repo, { apply }))
    assert.equal(result.state, "refused")
    advised = /with git (checkout --ignore-skip-worktree-bits -- [^:]+):/u.exec(result.message)?.[1]
    assert.equal(advised, `checkout --ignore-skip-worktree-bits -- ${file}`, result.message)
  }
  git(repo.clone, advised.split(" "))
  assert.equal((await joinWorkspace(join(repo, { apply: true }))).state, "joined")
  assert.ok(mainFiles(repo.bare).includes("desks/newbie/AGENTS.md"))
})

test("a join says to move a personal file before getting back the template folder it replaced", async () => {
  const repo = await adopted()
  git(repo.clone, ["update-index", "--skip-worktree", "desks/_template/_meta/friction.md"])
  const mine = path.join(repo.clone, "desks", "_template", "_meta")
  await removeTree(mine)
  await fs.appendFile(path.join(repo.clone, ".git", "info", "exclude"), "/desks/_template/_meta\n")
  await fs.writeFile(mine, "mine\n")
  const result = await joinWorkspace(join(repo))
  assert.equal(result.state, "refused")
  assert.match(result.message, /^Move desks\/_template\/_meta out of the way first: /u)
  assert.doesNotMatch(result.message, /git checkout/u)
})

test("a join names each template link it leaves out of the new desk", { skip: process.platform === "win32" && "needs links" }, async () => {
  const repo = await adopted()
  await fs.symlink("../../_shared", path.join(repo.clone, "desks", "_template", "shared"))
  await fs.symlink("nowhere.md", path.join(repo.clone, "desks", "_template", "gone.md"))
  git(repo.clone, ["add", "-A"])
  git(repo.clone, ["commit", "-qm", "links"])
  git(repo.clone, ["push", "-q", repo.bare, "main"])
  const plan = await joinWorkspace(join(repo))
  const open = await joinWorkspace(join(repo, { apply: true, gh: fakeGh(repo.bare, { merge: () => ({ code: 1, stderr: "blocked" }), view: () => ({ code: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED" }) }) }).gh }))
  assert.equal(open.state, "pr_open", open.message)
  const result = await joinWorkspace(join(repo, { apply: true }))
  assert.equal(result.state, "joined", result.message)
  for (const { message } of [plan, open, result]) assert.match(message, /Not copied into desks\/newbie\/: desks\/_template\/gone\.md, desks\/_template\/shared, because a link is copied only when it leads to a file the team committed\./u)
})

test("a join copies a template the team committed as a link", { skip: process.platform === "win32" && "needs links" }, async () => {
  const repo = await teamRepo({ "_meta/desks.md": "| alias | identity |\n|---|---|\n| pat | pat_example |\n", "template/AGENTS.md": "# {{alias}}\n", "desks/pat/x.md": "x" })
  await fs.symlink("../template", path.join(repo.clone, "desks", "_template"))
  git(repo.clone, ["add", "-A"])
  git(repo.clone, ["commit", "-qm", "link"])
  git(repo.clone, ["push", "-q", repo.bare, "main"])
  const result = await joinWorkspace(join(repo, { apply: true }))
  assert.equal(result.state, "joined", result.message)
  assert.equal(onMain(repo.bare, "desks/newbie/AGENTS.md"), "# newbie\n")
})

test("a join never publishes a private file the committed template links to", { skip: process.platform === "win32" && "needs links" }, async () => {
  const repo = await teamRepo({ ".gitignore": "/private/\n.DS_Store\n", "_meta/desks.md": "| alias | identity |\n|---|---|\n| pat | pat_example |\n", "guide.md": "for {{alias}}\n", "template/AGENTS.md": "# {{alias}}\n", "desks/pat/x.md": "x" })
  await fs.mkdir(path.join(repo.clone, "private"))
  await fs.writeFile(path.join(repo.clone, "private", "notes.md"), "secret\n")
  await fs.writeFile(path.join(repo.clone, "template", ".DS_Store"), "junk")
  await fs.symlink("../private/notes.md", path.join(repo.clone, "template", "notes.md"))
  await fs.symlink("../guide.md", path.join(repo.clone, "template", "guide.md"))
  await fs.symlink("../template", path.join(repo.clone, "desks", "_template"))
  git(repo.clone, ["add", "-A"])
  git(repo.clone, ["commit", "-qm", "links"])
  git(repo.clone, ["push", "-q", repo.bare, "main"])
  const files = ["desks/newbie/AGENTS.md", "desks/newbie/guide.md"]
  assert.deepEqual((await joinWorkspace(join(repo))).files, files)
  const result = await joinWorkspace(join(repo, { apply: true }))
  assert.equal(result.state, "joined", result.message)
  assert.deepEqual(mainFiles(repo.bare).filter((file) => file.startsWith("desks/newbie/")), files)
  assert.equal(onMain(repo.bare, "desks/newbie/guide.md"), "for newbie\n")
})

test("a join leaves out a private template file whose name has an accent or starts with a space", async () => {
  const names = ["r\u00e9sum\u00e9.md".normalize("NFD"), " diary.md"]
  // Ignored in the template alone, or everywhere, the new desk included.
  for (const rule of ["desks/_template/", ""]) {
    const repo = await adopted()
    git(repo.clone, ["config", "core.precomposeunicode", "true"])
    await fs.appendFile(path.join(repo.clone, ".git", "info", "exclude"), `${rule}r*sum*.md\n${rule}*diary.md\n`)
    for (const name of names) await fs.writeFile(path.join(repo.clone, "desks", "_template", name), "secret\n")
    const result = await joinWorkspace(join(repo, { apply: true }))
    assert.equal(result.state, "joined", result.message)
    assert.deepEqual(mainFiles(repo.bare).filter((file) => file.startsWith("desks/newbie/")), ["desks/newbie/AGENTS.md", "desks/newbie/README.md", "desks/newbie/_meta/friction.md"])
  }
})

test("a join copies a template link into a submodule only when the submodule committed the file", { skip: process.platform === "win32" && "needs links" }, async () => {
  const repo = await adopted()
  const vendor = path.join(repo.clone, "vendor")
  spawnSync("git", ["init", "-q", "-b", "main", vendor])
  await fs.writeFile(path.join(vendor, ".gitignore"), "private.md\n")
  await fs.writeFile(path.join(vendor, "guide.md"), "for {{alias}}\n")
  git(vendor, ["add", "-A"])
  git(vendor, ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "files"])
  await fs.writeFile(path.join(vendor, "private.md"), "secret\n")
  for (const name of ["guide.md", "private.md"]) await fs.symlink(`../../vendor/${name}`, path.join(repo.clone, "desks", "_template", name))
  git(repo.clone, ["add", "-A"])
  git(repo.clone, ["commit", "-qm", "links"])
  git(repo.clone, ["push", "-q", repo.bare, "main"])
  const result = await joinWorkspace(join(repo, { apply: true }))
  assert.equal(result.state, "joined", result.message)
  assert.equal(onMain(repo.bare, "desks/newbie/guide.md"), "for newbie\n")
  assert.equal(mainFiles(repo.bare).includes("desks/newbie/private.md"), false)
})

test("a member finishes their own join after the template changed", async () => {
  for (const behind of [true, false]) {
    const repo = await adopted()
    const stopped = await joinWorkspace(join(repo, { apply: true, gh: fakeGh(repo.bare, { create: { code: 1, stderr: "HTTP 502" } }).gh }))
    assert.equal(stopped.state, "failed", stopped.message)
    assert.ok(mainFiles(repo.bare).includes("desks/newbie/AGENTS.md"))
    await pushFromElsewhere(repo, { "desks/_template/NEW.md": "new\n" })
    if (!behind) {
      git(repo.clone, ["fetch", "-q", repo.bare, "main"])
      git(repo.clone, ["merge", "-q", "--ff-only", "FETCH_HEAD"])
      await fs.writeFile(path.join(repo.clone, "desks/newbie/notes.md"), "More work\n")
      git(repo.clone, ["add", "desks/newbie/notes.md"])
      git(repo.clone, ["commit", "-qm", "Member note\n\nCrew-Identity: newbie_example"])
      git(repo.clone, ["push", "-q", repo.bare, "main"])
    }
    const result = await joinWorkspace(join(repo, { apply: true }))
    assert.equal(result.state, "joined", result.message)
    assert.match(onMain(repo.bare, "_meta/desks.md"), /\| newbie \|/u)
  }
})

test("a retry can't register a desk whose original files were removed after publication", async () => {
  const repo = await adopted()
  const failed = await joinWorkspace(join(repo, { apply: true, gh: fakeGh(repo.bare, { create: { code: 1, stderr: "HTTP 502" } }).gh }))
  assert.equal(failed.state, "failed")
  git(repo.clone, ["rm", "-q", "desks/newbie/AGENTS.md"])
  git(repo.clone, ["commit", "-qm", "incomplete desk"])
  git(repo.clone, ["push", "-q", repo.bare, "main"])
  for (const apply of [false, true]) {
    const result = await joinWorkspace(join(repo, { apply }))
    assert.equal(result.state, "refused", result.message)
    assert.match(result.message, /Restore desks\/newbie\/AGENTS\.md/u)
    assert.doesNotMatch(onMain(repo.bare, "_meta/desks.md"), /newbie/u)
  }
})

for (const shape of ["absent", "folder", "link", "linked template"]) test(`a matching identity cannot register incomplete instructions: ${shape}`, { skip: process.platform === "win32" && shape.includes("link") }, async () => {
  const repo = await adopted()
  if (shape === "linked template") {
    git(repo.clone, ["mv", "desks/_template", "instructions"])
    await fs.symlink("../instructions", path.join(repo.clone, "desks/_template"))
  }
  await fs.mkdir(path.join(repo.clone, "desks/newbie"))
  await fs.writeFile(path.join(repo.clone, "desks/newbie/README.md"), "partial\n")
  if (shape === "folder") {
    await fs.mkdir(path.join(repo.clone, "desks/newbie/AGENTS.md"))
    await fs.writeFile(path.join(repo.clone, "desks/newbie/AGENTS.md/notes.md"), "not the instructions")
  }
  if (shape === "link") await fs.symlink("gone", path.join(repo.clone, "desks/newbie/AGENTS.md"))
  git(repo.clone, ["add", "-A"])
  git(repo.clone, ["commit", "-qm", "Incomplete desk\n\nCrew-Identity: newbie_example"])
  git(repo.clone, ["push", "-q", repo.bare, "main"])
  for (const apply of [false, true]) {
    const result = await joinWorkspace(join(repo, { apply }))
    assert.equal(result.state, "refused", result.message)
    assert.match(result.message, /Restore .*desks\/newbie\/AGENTS\.md/u)
    assert.doesNotMatch(onMain(repo.bare, "_meta/desks.md"), /newbie/u)
  }
})

for (const marked of [false, true]) test(`a later identity cannot stand in for missing ${marked ? "template" : "ownership"} at creation`, async () => {
  const repo = await teamRepo({ "_meta/crew.json": "{}\n" })
  await fs.mkdir(path.join(repo.clone, "desks/newbie"), { recursive: true })
  await fs.writeFile(path.join(repo.clone, "desks/newbie/README.md"), "old desk\n")
  git(repo.clone, ["add", "-A"])
  git(repo.clone, ["commit", "-qm", marked ? "Old desk\n\nCrew-Identity: newbie_example" : "Old desk"])
  await fs.mkdir(path.join(repo.clone, "desks/_template"))
  await fs.writeFile(path.join(repo.clone, "desks/_template/README.md"), "template\n")
  git(repo.clone, ["add", "-A"])
  git(repo.clone, ["commit", "-qm", "New template"])
  await fs.writeFile(path.join(repo.clone, "desks/newbie/note.md"), "note\n")
  git(repo.clone, ["add", "desks/newbie/note.md"])
  git(repo.clone, ["commit", "-qm", "Note\n\nCrew-Identity: newbie_example"])
  git(repo.clone, ["push", "-q", repo.bare, "main"])
  for (const apply of [false, true]) {
    const result = await joinWorkspace(join(repo, { apply }))
    assert.equal(result.state, "refused")
    assert.match(result.message, marked ? /original template could not be verified/u : /original desk commit could not be verified/u)
  }
  assert.equal(onMain(repo.bare, "_meta/desks.md"), null)
})

test("a join in a clone behind GitHub copies the template GitHub has now", async () => {
  const repo = await adopted()
  const other = await secondClone(repo)
  git(other, ["rm", "-q", "desks/_template/_meta/friction.md"])
  await fs.writeFile(path.join(other, "desks", "_template", "NEW.md"), "for {{alias}}\n")
  git(other, ["add", "-A"])
  git(other, ["commit", "-qm", "new template"])
  git(other, ["push", "-q", "origin", "main"])
  const result = await joinWorkspace(join(repo, { apply: true }))
  assert.equal(result.state, "joined", result.message)
  const files = ["desks/newbie/AGENTS.md", "desks/newbie/NEW.md", "desks/newbie/README.md"]
  assert.deepEqual(result.files, files)
  assert.deepEqual(mainFiles(repo.bare).filter((file) => file.startsWith("desks/newbie/")), files)
  assert.equal(onMain(repo.bare, "desks/newbie/NEW.md"), "for newbie\n")
})

test("a join whose first push loses a race lands although a commit hook changes a file", async () => {
  const repo = await adopted()
  const hook = path.join(repo.clone, ".git", "hooks", "pre-commit")
  await fs.mkdir(path.dirname(hook), { recursive: true })
  await fs.writeFile(hook, "#!/bin/sh\necho hook >> AGENTS.md\n", { mode: 0o755 })
  const other = await secondClone(repo)
  await fs.writeFile(path.join(other, "teammate.md"), "x\n")
  git(other, ["add", "-A"])
  git(other, ["commit", "-qm", "teammate change"])
  let raced = false
  const spawnGit = (cmd, args, options) => {
    if (!raced && args.includes("push")) {
      raced = true
      git(other, ["push", "-q", "origin", "main"])
    }
    return repo.spawnGit(cmd, args, options)
  }
  const result = await joinWorkspace(join(repo, { apply: true, spawnGit }))
  assert.equal(raced, true)
  assert.equal(result.state, "joined", result.message)
  assert.ok(mainFiles(repo.bare).includes("teammate.md"))
})

test("a join with a template file deleted by hand says to commit or stash, not to widen the checkout", async () => {
  const repo = await adopted()
  await fs.rm(path.join(repo.clone, "desks", "_template", "README.md"))
  const result = await joinWorkspace(join(repo, { apply: true }))
  assert.equal(result.state, "refused")
  assert.match(result.message, /^Commit or stash this clone's uncommitted changes/u)
})

test("a join says an ignored desk left on this computer is only here", async () => {
  const repo = await adopted()
  await fs.appendFile(path.join(repo.clone, ".git", "info", "exclude"), "/desks/newbie/\n")
  await fs.cp(path.join(repo.clone, "desks", "_template"), path.join(repo.clone, "desks", "newbie"), { recursive: true })
  for (const apply of [false, true]) {
    const result = await joinWorkspace(join(repo, { apply }))
    assert.equal(result.state, "refused")
    assert.match(result.message, /^Move desks\/newbie\/ out of the way first: it is only on this computer, not in the team's repository/u)
  }
})

test("a returning identity keeps its recorded alias, whatever alias is offered", async () => {
  const repo = await adopted()
  const result = await joinWorkspace(join(repo, { identity: "TEST-FOUNDER-PLACEHOLDER", alias: "someone-else", apply: true }))
  assert.equal(result.state, "member")
  assert.equal(result.alias, "test-founder")
})

test("a new member of a dual-repo workspace whose tooling repository holds a plugin gets its install command", async () => {
  const repo = await adopted({ tooling: { repo: "acme/team-tooling", path: "plugins/team", plugin: "team" } })
  const result = await joinWorkspace(join(repo, { apply: true, gh: fakeGh(repo.bare).gh }))
  assert.equal(result.state, "joined", result.message)
  assert.equal(result.tooling.install.copilot, "agency plugin install github:acme/team-tooling:plugins/team@main --engine copilot --cache-policy auto --cache-ttl 0")
  assert.match(result.message, /Install the team's tooling, plugin team from acme\/team-tooling\.$/u)
  assert.ok(readCrewRoster(repo.clone).some((row) => row.alias === "newbie"))
})

test("a monorepo made before this change, with no _meta/crew.json: join works as before and installs from plugins/", async () => {
  const roster = "# Desks\n\n| alias | identity | path | repo | worker_variant | write_subtree |\n|---|---|---|---|---|---|\n| pat | pat_example | desks/pat | acme/team | crew | desks/pat |\n"
  const repo = memberClone(await teamRepo({
    "AGENTS.md": "# Placeholder crew\n",
    "_meta/desks.md": roster,
    "desks/_template/AGENTS.md": "# {{alias}}\n",
    "desks/pat/AGENTS.md": "# pat\n",
    "_shared/landscape/README.md": "Facts\n",
    "_shared/decisions/README.md": "Decisions\n",
    "plugins/team/.claude-plugin/plugin.json": "{\"name\":\"team\"}\n",
  }))
  const status = await crewStatus({ repo: repo.clone, spawnGit: repo.spawnGit })
  assert.equal(status.setup, "monorepo")
  const result = await joinWorkspace(join(repo, { apply: true, gh: fakeGh(repo.bare).gh }))
  assert.equal(result.state, "joined", result.message)
  assert.equal(result.tooling.install.copilot, "agency plugin install github:acme/team:plugins/team@main --engine copilot --cache-policy auto --cache-ttl 0")
  assert.match(result.message, /Install the team's tooling, plugin team from plugins\/team in this workspace\.$/u)
  assert.deepEqual(readCrewRoster(repo.clone).map((row) => row.alias), ["pat", "newbie"])
  assert.equal(onMain(repo.bare, "desks/newbie/AGENTS.md"), "# newbie\n")
  assert.equal(onMain(repo.bare, "_meta/crew.json"), null, "join writes no declaration")
})

test("a teammate whose desk lands between fetch and push: the own-desk push is rebuilt and both desks survive", async () => {
  const repo = await adopted()
  let raced = false
  const spawnGit = (cmd, args, options) => {
    // Just before the own-desk push, another newcomer's desk lands on main.
    if (!raced && args.includes("push") && git(repo.clone, ["log", "-1", "--format=%s"]).includes("desk")) {
      raced = true
      const other = path.join(repo.base, "racer")
      spawnSync("git", ["clone", "-q", repo.bare, other])
      mkdirSync(path.join(other, "desks", "other"), { recursive: true })
      appendFileSync(path.join(other, "desks", "other", "AGENTS.md"), "# other\n")
      spawnSync("git", ["-C", other, "add", "-A"])
      spawnSync("git", ["-C", other, "-c", "user.email=o@example.com", "-c", "user.name=O", "commit", "-qm", "other's desk"])
      spawnSync("git", ["-C", other, "push", "-q", "origin", "main"])
    }
    return repo.spawnGit(cmd, args, options)
  }
  const result = await joinWorkspace(join(repo, { apply: true, spawnGit, gh: fakeGh(repo.bare).gh }))
  assert.equal(result.state, "joined", result.message)
  assert.ok(raced)
  const files = mainFiles(repo.bare)
  assert.ok(files.includes("desks/other/AGENTS.md"))
  assert.ok(files.includes("desks/newbie/AGENTS.md"))
})

test("a teammate's conflicting roster change: the roster row is rebuilt on the new main", async () => {
  const repo = await adopted()
  let created = false
  const { gh } = fakeGh(repo.bare)
  const racing = async (args) => {
    const answer = await gh(args)
    if (args[1] === "create" && !created) {
      created = true
      const roster = onMain(repo.bare, "_meta/desks.md")
      await pushFromElsewhere(repo, { "_meta/desks.md": `${roster}| other | other_example | desks/other | acme/team | crew | desks/other |\n` })
    }
    return answer
  }
  const result = await joinWorkspace(join(repo, { apply: true, gh: racing }))
  assert.equal(result.state, "joined", result.message)
  assert.deepEqual(readCrewRoster(repo.clone).map((row) => row.alias), ["test-founder", "other", "newbie"])
})

test("a join interrupted after the desk was pushed finishes the roster row on the next run", async () => {
  const repo = await adopted()
  const { gh } = fakeGh(repo.bare, { create: { code: 1 } })
  const first = await joinWorkspace(join(repo, { apply: true, gh }))
  assert.equal(first.state, "failed")
  assert.match(first.message, /desks\/newbie\/ is pushed; run join again to add the roster row/u)
  assert.ok(mainFiles(repo.bare).includes("desks/newbie/AGENTS.md"))
  const second = await joinWorkspace(join(repo, { apply: true, gh: fakeGh(repo.bare).gh }))
  assert.equal(second.state, "joined", second.message)
  assert.equal(second.resumed, true)
})

test("join refuses before writing: not a Crew workspace, a taken alias, a bad alias, a missing template, a stray desk", async () => {
  const plain = await teamRepo(CIT_SHAPED)
  const notCrew = await joinWorkspace(join(plain, { apply: true }))
  assert.equal(notCrew.state, "not_crew")
  assert.match(notCrew.message, /^This repository is not a Crew workspace yet\. To make it one, start a crew in it with crew:start-crew/u)

  const repo = await adopted()
  const taken = await joinWorkspace(join(repo, { alias: "test-founder", apply: true }))
  assert.equal(taken.state, "refused")
  assert.match(taken.message, /the alias test-founder belongs to test-founder-placeholder; choose another alias/u)
  for (const [alias, reason] of [["", /an alias is required/u], ["_template", /is not a valid alias/u], ["UPPER", /is not a valid alias/u]]) {
    const bad = await joinWorkspace(join(repo, { alias, apply: true }))
    assert.equal(bad.state, "refused")
    assert.match(bad.message, reason)
  }
  assert.match((await joinWorkspace(join(repo, { identity: "", apply: true }))).message, /Pass an identity/u)

  const stray = await teamRepo({ ...CIT_SHAPED, "_meta/desks.md": "| alias | identity |\n|---|---|\n| pat | pat_example |\n", "desks/_template/AGENTS.md": "# {{alias}}\n", "desks/newbie/notes.md": "someone's notes\n" })
  const strayResult = await joinWorkspace(join(stray, { apply: true }))
  assert.equal(strayResult.state, "refused")
  assert.match(strayResult.message, /desks\/newbie\/ already exists and does not match the template/u)

  const noTemplate = await teamRepo({ "_meta/desks.md": "| alias | identity |\n|---|---|\n| pat | pat_example |\n", "desks/pat/AGENTS.md": "x" })
  const missing = await joinWorkspace(join(noTemplate, { apply: true }))
  assert.equal(missing.state, "refused")
  assert.match(missing.message, /Add the missing files to desks\/_template\/ first: it is missing or empty/u)
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
})

test("the template is copied whole: hidden and nested files, and only {{alias}} and {{identity}} change", async () => {
  const repo = await teamRepo({
    "_meta/desks.md": "# Desks\n\n| alias | identity | path |\n|---|---|---|\n| pat | pat_example | desks/pat |\n\nNotes after the table stay.\n",
    "desks/_template/.keep": "",
    "desks/_template/deep/er/note.md": "{{alias}} / {{identity}} / {{other}}\n",
    "desks/pat/x.md": "x",
  }, {})
  const result = await joinWorkspace(join(repo, { apply: true, gh: fakeGh(repo.bare).gh }))
  assert.equal(result.state, "joined", result.message)
  assert.equal(onMain(repo.bare, "desks/newbie/.keep"), "")
  assert.equal(onMain(repo.bare, "desks/newbie/deep/er/note.md"), "newbie / newbie_example / {{other}}\n")
  // The row follows the roster's own columns, and the text around the table is kept.
  assert.equal(onMain(repo.bare, "_meta/desks.md"), "# Desks\n\n| alias | identity | path |\n|---|---|---|\n| pat | pat_example | desks/pat |\n| newbie | newbie_example | desks/newbie |\n\nNotes after the table stay.\n")
})

test("a legacy desk template without a declaration or roster gets its first row", async () => {
  const repo = await teamRepo({ "desks/_template/AGENTS.md": "# {{alias}}\n" })
  const result = await joinWorkspace(join(repo, { apply: true, gh: fakeGh(repo.bare).gh }))
  assert.equal(result.state, "joined", result.message)
  assert.match(onMain(repo.bare, "_meta/desks.md"), /\| alias \| identity \| path \| repo \| worker_variant \| write_subtree \|\n\|[-|]+\|\n\| newbie \| newbie_example \| desks\/newbie \| acme\/team \| crew \| desks\/newbie \|\n$/u)
})

test("a join whose own-desk push is refused stops before the roster", async () => {
  const repo = await adopted()
  const spawnGit = (cmd, args, options) => (args.includes("push") ? { status: 1, stdout: "", stderr: "remote: Permission denied\nmore" } : repo.spawnGit(cmd, args, options))
  const result = await joinWorkspace(join(repo, { apply: true, spawnGit }))
  assert.equal(result.state, "failed")
  assert.equal(result.stage, "push")
  assert.match(result.message, /Permission denied/u)
  assert.equal(readCrewRoster(repo.clone).some((row) => row.alias === "newbie"), false)
  // Nothing half-done is left: the clone is back where it started, and nothing reached main.
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), bareGit(repo.bare, ["rev-parse", "main"]))
  await assert.rejects(fs.access(path.join(repo.clone, "desks", "newbie")))
})
