import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { fakeGh, git, noWait, onMain, teamRepo } from "./_fixtures.js"
import { joinWorkspace } from "../../../../../plugins/desk/mcp/src/crew/workspace.js"

const join = (repo, apply = false) => joinWorkspace({
  repo: repo.clone, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh,
  identity: "newbie_example", alias: "newbie", apply, wait: noWait, now: () => 1767225600000,
})

const fixture = () => teamRepo({
  "_meta/crew.json": "{\"schema_version\":1}\n",
  "_meta/desks.md": "| alias | identity | path |\n|---|---|---|\n",
  "desks/_template/AGENTS.md": "# {{alias}}\n",
  "desks/_template/nested/note.md": "{{identity}}\n",
  "references/instructions.md": "Instructions for {{alias}}\n",
})

async function proveRecovery(repo, omitted) {
  const before = git(repo.clone, ["rev-parse", "HEAD"])
  const index = git(repo.clone, ["ls-files", "-t", "--stage"])
  const preview = await join(repo)
  const applied = await join(repo, true)
  assert.equal(preview.state, "refused", preview.message)
  assert.equal(applied.state, "refused", applied.message)
  assert.equal(applied.message, preview.message)
  assert.match(preview.message, /checkout is partial/u)
  assert.ok(preview.message.includes(omitted), preview.message)
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), before)
  assert.equal(git(repo.clone, ["ls-files", "-t", "--stage"]), index)
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
  assert.equal(onMain(repo.bare, "desks/newbie/AGENTS.md"), null)
  const command = /Run (git sparse-checkout disable) in a clean clone/u.exec(preview.message)
  assert.ok(command, preview.message)
  git(repo.clone, command[1].split(" ").slice(1))
  assert.equal((await join(repo)).state, "plan")
  const result = await join(repo, true)
  assert.equal(result.state, "joined", result.message)
  assert.equal(onMain(repo.bare, "desks/newbie/AGENTS.md"), "# newbie\n")
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
}

test("preview and apply reject an excluded destination in cone and non-cone checkouts, then the advised command enables the join", async () => {
  for (const patterns of [
    ["--cone", "_meta", "desks/_template"],
    ["--no-cone", "/*", "!/desks/newbie/"],
    ["--no-cone", "/*", "!/desks/newbie/nested/note.md"],
  ]) {
    const repo = await fixture()
    git(repo.clone, ["sparse-checkout", "set", ...patterns])
    await proveRecovery(repo, patterns.at(-1).includes("nested") ? "desks/newbie/nested/note.md" : "desks/newbie/")
  }
})

test("a sparse checkout containing every required path joins without widening it", async () => {
  const repo = await fixture()
  git(repo.clone, ["sparse-checkout", "set", "--cone", "_meta", "desks/_template", "desks/newbie"])
  const patterns = git(repo.clone, ["sparse-checkout", "list"])
  assert.equal((await join(repo)).state, "plan")
  const result = await join(repo, true)
  assert.equal(result.state, "joined", result.message)
  assert.equal(onMain(repo.bare, "desks/newbie/nested/note.md"), "newbie_example\n")
  assert.equal(git(repo.clone, ["sparse-checkout", "list"]), patterns)
  assert.equal(git(repo.clone, ["config", "--bool", "core.sparseCheckout"]), "true")
})

async function makeLink(t, repo, target, relative, type = "file") {
  const file = path.join(repo.clone, relative)
  try {
    await fs.symlink(target, file, type)
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(error.code)) throw error
    t.skip(`The OS refuses symbolic links here (${error.code})`)
    return false
  }
  assert.ok((await fs.lstat(file)).isSymbolicLink())
  git(repo.clone, ["config", "core.symlinks", "true"])
  git(repo.clone, ["add", "-A"])
  git(repo.clone, ["commit", "-qm", "Link the template"])
  git(repo.clone, ["push", "-q", repo.bare, "main"])
  assert.match(git(repo.clone, ["ls-files", "--stage", "--", relative]), /^120000 /u)
  return true
}

test("an excluded committed template link target is diagnosed before copying, then recovery copies its contents", async (t) => {
  const repo = await fixture()
  if (!await makeLink(t, repo, "instructions.md", "references/alias.md")) return
  if (!await makeLink(t, repo, "../../references/alias.md", "desks/_template/instructions.md")) return
  git(repo.clone, ["sparse-checkout", "set", "--cone", "_meta", "desks/_template", "desks/newbie"])
  await proveRecovery(repo, "references/instructions.md")
  assert.equal(onMain(repo.bare, "desks/newbie/instructions.md"), "Instructions for newbie\n")
})

test("a sparse checkout including a linked template's target joins without extra steps", async (t) => {
  const repo = await fixture()
  if (!await makeLink(t, repo, "../../references/instructions.md", "desks/_template/instructions.md")) return
  git(repo.clone, ["sparse-checkout", "set", "--cone", "_meta", "desks/_template", "desks/newbie", "references"])
  assert.equal((await join(repo)).state, "plan")
  const result = await join(repo, true)
  assert.equal(result.state, "joined", result.message)
  assert.equal(onMain(repo.bare, "desks/newbie/instructions.md"), "Instructions for newbie\n")
  assert.equal(git(repo.clone, ["config", "--bool", "core.sparseCheckout"]), "true")
})

test("a template directory linked to an excluded committed folder is partial, not missing or empty", async (t) => {
  const repo = await fixture()
  await fs.rename(path.join(repo.clone, "desks/_template"), path.join(repo.clone, "team-template"))
  if (!await makeLink(t, repo, "../team-template", "desks/_template", "dir")) return
  git(repo.clone, ["sparse-checkout", "set", "--cone", "_meta", "desks/newbie"])
  await proveRecovery(repo, "team-template/")
})

test("an excluded template directory link is partial even when its target is included", async (t) => {
  const repo = await fixture()
  await fs.rename(path.join(repo.clone, "desks/_template"), path.join(repo.clone, "team-template"))
  if (!await makeLink(t, repo, "../team-template", "desks/_template", "dir")) return
  git(repo.clone, ["sparse-checkout", "set", "--no-cone", "/*", "!/desks/_template"])
  await proveRecovery(repo, "desks/_template")
})

test("an unreadable sparse-rule check refuses both routes before any write", async () => {
  const repo = await fixture()
  git(repo.clone, ["sparse-checkout", "set", "--cone", "_meta", "desks/_template", "desks/newbie"])
  const spawnGit = repo.spawnGit
  repo.spawnGit = (cmd, args, options) => args.includes("check-rules")
    ? { status: 1, stdout: "", stderr: "rules unavailable" }
    : spawnGit(cmd, args, options)
  const preview = await join(repo)
  assert.equal(preview.state, "refused", preview.message)
  assert.match(preview.message, /git sparse-checkout disable.*could not verify/u)
  assert.equal((await join(repo, true)).message, preview.message)
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
  assert.equal(onMain(repo.bare, "desks/newbie/AGENTS.md"), null)
})

test("link targets come from the index even when Git checks the link out as text", async () => {
  const repo = await fixture()
  const file = path.join(repo.clone, "desks/_template/instructions.md")
  await fs.writeFile(file, "../../references/instructions.md")
  const blob = git(repo.clone, ["hash-object", "-w", file])
  git(repo.clone, ["config", "core.symlinks", "false"])
  git(repo.clone, ["update-index", "--add", "--cacheinfo", `120000,${blob},desks/_template/instructions.md`])
  git(repo.clone, ["commit", "-qm", "Record the template link"])
  git(repo.clone, ["sparse-checkout", "set", "--cone", "_meta", "desks/_template", "desks/newbie"])
  const preview = await join(repo)
  assert.equal(preview.state, "refused", preview.message)
  assert.match(preview.message, /checkout is partial.*references\/instructions.md/u)
  assert.equal((await join(repo, true)).message, preview.message)
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
})
