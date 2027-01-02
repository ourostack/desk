// What the tests of `desk_save` from a linked worktree share.
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { assertRoute } from "./_route_around.js"

export function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

// A linked worktree whose desk is at `desk` in the repository ("" for its top), with `files` on the default branch.
export async function remoteFixture(files, desk = "") {
  const base = await mkTempDeskRoot()
  const [root, origin, worktree] = ["desk", "origin.git", "worktree"].map((name) => path.join(base, name))
  git(base, ["init", "-q", "--bare", "-b", "main", origin])
  git(base, ["init", "-q", "-b", "main", root])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, desk, name)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
  }
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Seed"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  git(root, ["worktree", "add", "-q", "-b", "save-lane", worktree, "origin/main"])
  const at = (name) => path.join(worktree, desk, name)
  return {
    root, worktree, deskRoot: path.join(worktree, desk), at,
    write: (name, text) => fs.writeFile(at(name), text),
    published: () => git(origin, ["ls-tree", "-r", "--name-only", "main"]).split("\n").map((name) => path.posix.relative(desk, name)),
    show: (name) => git(origin, ["show", `main:${path.posix.join(desk, name)}`]),
    save: (paths, extra = {}) => desk_save({ deskRoot: path.join(worktree, desk), input: { paths, message: "Save notes" }, schedulePush() {}, ...extra }),
  }
}

// Pushes to the default branch as another session would: `change` edits the main checkout.
export async function push(root, change) {
  await change((name, text) => fs.mkdir(path.dirname(path.join(root, name)), { recursive: true }).then(() => fs.writeFile(path.join(root, name), text)))
  git(root, ["add", "-A"])
  git(root, ["commit", "-qm", "Another session"])
  git(root, ["push", "-q", "origin", "main"])
}

// Runs the commands an answer gives, as its reader would.
export const follow = (step) => {
  const commands = [...step.matchAll(/run (git .+?)(?: and then (git .+?))?(?:, make |, then |, and )/gu)].flatMap((found) => found.slice(1).filter(Boolean))
  assert.ok(commands.length > 0, step)
  for (const command of commands) {
    const ran = process.platform === "win32"
      ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `${command}; exit $LASTEXITCODE`], { encoding: "utf8" })
      : spawnSync("sh", ["-c", command], { encoding: "utf8" })
    assert.equal(ran.status, 0, `${command}: ${ran.stderr}`)
  }
}

export const refused = (answer, name) => {
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /nothing was published/u)
  assert.ok(answer.commit.reason.includes(name), answer.commit.reason)
  assertRoute(answer.commit.route_around)
  return answer.commit.route_around.steps[1].step
}

// A worktree branch with a commit of its own can't fast-forward to what Desk publishes from it.
export async function diverged(files) {
  const fixture = await remoteFixture(files)
  await fixture.write("lane.md", "lane\n")
  git(fixture.worktree, ["add", "lane.md"])
  git(fixture.worktree, ["commit", "-qm", "Lane"])
  return { ...fixture, pushLatest: (change) => { git(fixture.root, ["pull", "-q", "origin", "main"]); return push(fixture.root, change) } }
}

export const posix = { skip: process.platform === "win32" && "the steps are run with sh" }

// Publishes, and then cuts off the answer to the push and the look at the remote that follows it.
export const cutOffAnswer = (lands) => {
  let sent = false
  return (command, args, options) => {
    if (sent && args.includes("fetch")) return { status: null, stdout: "", stderr: "" }
    if (!args.includes("push")) return spawnSync(command, args, options)
    sent = true
    if (lands) assert.equal(spawnSync(command, args, options).status, 0)
    return { status: null, stdout: "", stderr: "" }
  }
}

export const refusingHook = async (root) => {
  const hook = path.join(root, ".git", "hooks", "pre-commit")
  await fs.mkdir(path.dirname(hook), { recursive: true })
  await fs.writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  return hook
}
