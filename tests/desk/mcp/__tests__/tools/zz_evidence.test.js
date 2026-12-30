import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { publishCardCommit } from "../../../../../plugins/desk/mcp/src/util/main-publish.js"
import { fitsCommandLine } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { removeTree } from "../_remove_tree.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { assertRoute } from "./_route_around.js"

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

async function remoteFixture(files, desk = "") {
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
async function push(root, change) {
  await change((name, text) => fs.mkdir(path.dirname(path.join(root, name)), { recursive: true }).then(() => fs.writeFile(path.join(root, name), text)))
  git(root, ["add", "-A"])
  git(root, ["commit", "-qm", "Another session"])
  git(root, ["push", "-q", "origin", "main"])
}
async function diverged(files) {
  const fixture = await remoteFixture(files)
  await fixture.write("lane.md", "lane\n")
  git(fixture.worktree, ["add", "lane.md"])
  git(fixture.worktree, ["commit", "-qm", "Lane"])
  return { ...fixture, pushLatest: (change) => { git(fixture.root, ["pull", "-q", "origin", "main"]); return push(fixture.root, change) } }
}
const cutOffAnswer = (lands) => {
  let sent = false
  return (command, args, options) => {
    if (sent && args.includes("fetch")) return { status: null, stdout: "", stderr: "" }
    if (!args.includes("push")) return spawnSync(command, args, options)
    sent = true
    if (lands) assert.equal(spawnSync(command, args, options).status, 0)
    return { status: null, stdout: "", stderr: "" }
  }
}

const row = (name, before, answer, after) => {
  const one = (v) => v === null ? "(no file)" : JSON.stringify(v)
  const named = answer.status === "committed" ? "" : ` | ${answer.commit?.reason ?? ""} | step: ${answer.commit?.route_around?.steps?.map((s) => s.step).join(" / ")}`
  console.log(`ROW | ${name} | ${one(before)} | ${answer.status} | ${one(after)}${named}`)
}
const look = (f, name) => f.published().includes(name) ? f.show(name) : null
const run = (name, body) => test(name, () => body(name))
const plain = (what, files, theirs, mine, input, file) => {
  for (const during of [false, true]) run(`${what}, push ${during ? "during" : "before"} the save`, async (name) => {
    const f = await diverged(files)
    let before
    const doPush = () => { theirs(f.root); git(f.root, ["add", "-A"]); git(f.root, ["commit", "-qm", "Another session"]); git(f.root, ["push", "-q", "origin", "main"]); before = look(f, file) }
    let pending = during
    const spawnGit = (c, a, o) => { if (pending && a.includes("push")) { pending = false; doPush() } return spawnSync(c, a, o) }
    if (!during) doPush()
    await mine(f)
    const answer = input.files ? await desk_save({ deskRoot: f.deskRoot, input: { ...input, message: "Save" }, spawnGit, schedulePush() {} }) : await f.save(input.paths, { spawnGit })
    row(name, before, answer, look(f, file))
  })
}
const put = (n, t) => (root) => writeFileSync(path.join(root, n), t)
const N = { "notes/a.md": "a\n", "other.md": "other\n" }
plain("edit", N, put("notes/a.md", "theirs\n"), (f) => f.write("notes/a.md", "mine\n"), { paths: ["notes/a.md"] }, "notes/a.md")
plain("`files`", N, put("notes/a.md", "theirs\n"), () => {}, { files: [{ path: "notes/a.md", content: "mine\n" }] }, "notes/a.md")
plain("deletion", N, put("notes/a.md", "theirs\n"), (f) => fs.rm(f.at("notes/a.md")), { paths: ["notes/a.md"] }, "notes/a.md")
plain("move, old side", N, put("notes/a.md", "theirs\n"), (f) => fs.rename(f.at("notes/a.md"), f.at("notes/b.md")), { paths: ["notes/a.md", "notes/b.md"] }, "notes/a.md")
plain("move, new side", N, put("notes/b.md", "theirs\n"), (f) => fs.rename(f.at("notes/a.md"), f.at("notes/b.md")), { paths: ["notes/a.md", "notes/b.md"] }, "notes/b.md")
plain("folder", N, put("notes/a.md", "theirs\n"), (f) => f.write("notes/a.md", "mine\n"), { paths: ["notes"] }, "notes/a.md")
plain("unrelated push", N, put("other.md", "theirs\n"), (f) => f.write("notes/a.md", "mine\n"), { paths: ["notes/a.md"] }, "other.md")
run("finding 1: save during a merge that is then aborted", async (name) => {
  const f = await diverged({ "a.md": "a\n" })
  await f.write("a.md", "mine\n"); git(f.worktree, ["commit", "-qam", "Mine"])
  await f.pushLatest((w) => w("a.md", "theirs\n"))
  git(f.worktree, ["fetch", "-q", "origin"])
  spawnSync("git", ["-C", f.worktree, "merge", "-q", "origin/main"])
  await f.write("a.md", "theirs\nmine\n"); git(f.worktree, ["add", "a.md"])
  await f.save(["a.md"]); git(f.worktree, ["merge", "--abort"])
  const before = look(f, "a.md")
  await f.write("a.md", "mine\nmore\n")
  row(name, before, await f.save(["a.md"]), look(f, "a.md"))
})
run("finding 2: somebody undid this branch's squashed work", async (name) => {
  const f = await diverged({ "a.md": "a\n" })
  for (const t of ["one\n", "two\n"]) { await f.write("a.md", t); git(f.worktree, ["commit", "-qam", t.trim()]); await push(f.root, (w) => w("a.md", t)) }
  await push(f.root, (w) => w("a.md", "one\n"))
  const before = look(f, "a.md")
  await f.write("a.md", "two\nmore\n")
  row(name, before, await f.save(["a.md"]), look(f, "a.md"))
})
run("finding 3: an earlier save landed but its answer was lost", async (name) => {
  const f = await diverged({ "a.md": "a\n" })
  await f.write("a.md", "one\n"); await f.save(["a.md"], { spawnGit: cutOffAnswer(true) })
  const before = look(f, "a.md")
  await f.write("a.md", "two\n")
  row(name, before, await f.save(["a.md"]), look(f, "a.md"))
})
run("finding 4: an earlier commit's pull request lands after merging main", async (name) => {
  const f = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  for (const t of ["one\n", "two\n"]) { await f.write("a.md", t); git(f.worktree, ["commit", "-qam", t.trim()]) }
  await push(f.root, (w) => w("b.md", "theirs\n"))
  git(f.worktree, ["fetch", "-q", "origin"]); git(f.worktree, ["merge", "-q", "--no-edit", "origin/main"])
  await push(f.root, (w) => w("a.md", "one\n"))
  const before = look(f, "a.md")
  await f.write("a.md", "two\nmore\n")
  row(name, before, await f.save(["a.md"]), look(f, "a.md"))
})
run("follow the refused save's recovery and retain both edits", async (name) => {
  const f = await diverged({ "notes/a.md": "top\nbottom\n" })
  await f.pushLatest((write) => write("notes/a.md", "theirs\nbottom\n"))
  await f.write("notes/a.md", "top\nmine\n")
  const first = await f.save(["notes/a.md"])
  row(`${name}: first answer`, "theirs\nbottom", first, look(f, "notes/a.md"))
  if (first.status === "committed") return
  assert.match(first.commit.reason, /nothing was published/u)
  assert.match(first.commit.reason, /restore --source=origin\/main --staged --worktree/u)
  git(f.worktree, ["restore", "--source=origin/main", "--staged", "--worktree", "--", "notes/a.md"])
  git(f.worktree, ["commit", "-qm", "Take in origin/main", "--", "notes/a.md"])
  await f.write("notes/a.md", "theirs\nmine\n")
  const second = await f.save(["notes/a.md"])
  row(`${name}: resend`, "theirs\nbottom", second, look(f, "notes/a.md"))
  assert.equal(second.status, "committed")
  assert.equal(look(f, "notes/a.md"), "theirs\nmine")
})
