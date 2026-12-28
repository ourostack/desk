// Commits in a card's worktrees that no remote has: named by task_update and session start with the command that pushes them, and by neither when Desk can't be sure.

import { test, after } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { pushHold, unpushedLines, unpushedWork } from "../../../../../plugins/desk/mcp/src/desk/unpushed-work.js"
import { shellQuote } from "../../../../../plugins/desk/mcp/src/desk/resources.js"
import { bootOnce } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { removeTreeSync } from "../_remove_tree.js"

const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "desk-unpushed-")))
after(() => removeTreeSync(scratch))
const BUDGET = { budgetMs: 60_000 }
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()

let made = 0
/** A remote with one commit on main and a clone of it on branch `work`, `commits` ahead. */
function clone({ commits = 1 } = {}) {
  made += 1
  const base = path.join(scratch, `case ${made}`)
  mkdirSync(base)
  const remote = path.join(base, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote])
  const dir = path.join(base, "work tree")
  execFileSync("git", ["clone", "-q", remote, dir], { stdio: "ignore" })
  git(dir, "checkout", "-q", "-B", "main")
  commit(dir, "start")
  git(dir, "push", "-q", "-u", "origin", "main")
  git(dir, "checkout", "-q", "-b", "work")
  for (let index = 0; index < commits; index += 1) commit(dir, `work-${index}`)
  return { remote, dir }
}
function commit(dir, name) {
  writeFileSync(path.join(dir, `${name}.txt`), `${name}\n`)
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", name)
}
const COLUMNS = "| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |"
const body = (dirs, { note = "", terminal = "" } = {}) => [note, "", "## Resources", "", COLUMNS, "|---|---|---|---|---|---|", ...dirs.map((dir) => `| worktree:${dir} | t | — | remove | — | ${terminal} |`), ""].join("\n")
const look = (dirs, options) => unpushedWork([{ name: "t/fix", slug: "fix", body: body([dirs].flat(), options) }], BUDGET)

test("names the worktree, the number of commits and a command that pushes them, then goes quiet", async () => {
  const { dir } = clone({ commits: 2 })
  const found = await look(dir)
  assert.deepEqual(found, [{ card: "t/fix", worktree: dir, branch: "work", commits: 2, push_command: `git -C ${shellQuote(dir)} push -u origin HEAD` }])
  git(dir, "push", "-q", "-u", "origin", "HEAD")
  assert.deepEqual(await look(dir), [])
  commit(dir, "later")
  assert.equal((await look(dir))[0].commits, 1)
})

test("a push this clone has no record of counts as pushed", async () => {
  const { remote, dir } = clone()
  git(dir, "push", "-q", remote, "HEAD:refs/heads/elsewhere")
  assert.deepEqual(await look(dir), [])
})

test("a branch merged by squash and deleted is quiet, by its pull request ref or by its content", async () => {
  const squash = ({ dir }, { keepPull }) => {
    git(dir, "push", "-q", "-u", "origin", "HEAD")
    if (keepPull) git(dir, "push", "-q", "origin", "HEAD:refs/pull/7/head")
    git(dir, "checkout", "-q", "main")
    git(dir, "merge", "-q", "--squash", "work")
    git(dir, "commit", "-q", "-m", "squashed")
    if (keepPull) commit(dir, "main-moved-on")
    git(dir, "push", "-q", "origin", "main")
    git(dir, "push", "-q", "origin", "--delete", "work")
    git(dir, "checkout", "-q", "work")
  }
  const pull = clone()
  squash(pull, { keepPull: true })
  assert.deepEqual(await look(pull.dir), [])
  commit(pull.dir, "after the merge")
  assert.equal((await look(pull.dir))[0].commits, 1)

  const content = clone({ commits: 2 })
  squash(content, { keepPull: false })
  assert.deepEqual(await look(content.dir), [])
})

test("quiet when the remote can't be read, there is none, the row is settled or the worktree isn't here", async () => {
  const gone = clone()
  git(gone.dir, "remote", "set-url", "origin", path.join(scratch, "no-such-remote.git"))
  assert.deepEqual(await look(gone.dir), [])
  const alone = clone()
  git(alone.dir, "remote", "remove", "origin")
  assert.deepEqual(await look(alone.dir), [])
  const { dir } = clone()
  assert.deepEqual(await look(dir, { terminal: "removed-and-absent: checked" }), [])
  assert.equal((await look(dir, { terminal: "retained-with-trigger: pull request open" })).length, 1)
  assert.deepEqual(await look(path.join(scratch, "not-here")), [])
  mkdirSync(path.join(dir, "inside"))
  assert.deepEqual(await look(path.join(dir, "inside")), [])
})

test("quiet when the branch on the remote has commits this clone hasn't fetched", async () => {
  const { remote, dir } = clone()
  const other = `${dir} other`
  execFileSync("git", ["clone", "-q", remote, other], { stdio: "ignore" })
  git(other, "checkout", "-q", "-b", "work")
  commit(other, "theirs")
  git(other, "push", "-q", "origin", "work")
  assert.deepEqual(await look(dir), [])
})

test("the command pushes to a new branch from the default branch, a detached HEAD and a rewritten branch", async () => {
  const runs = async (dir) => {
    const [{ push_command: command }] = await look(dir)
    assert.match(command, /HEAD:refs\/heads\//u)
    const target = command.match(/HEAD:(refs\/heads\/\S+?)'?$/u)[1]
    git(dir, "push", "-q", "origin", `HEAD:${target}`)
    assert.deepEqual(await look(dir), [])
    return target
  }
  const onMain = clone({ commits: 0 })
  git(onMain.dir, "checkout", "-q", "main")
  commit(onMain.dir, "on main")
  assert.match(await runs(onMain.dir), /^refs\/heads\/fix-[0-9a-f]{8}$/u)
  const detached = clone()
  git(detached.dir, "checkout", "-q", "--detach")
  assert.match(await runs(detached.dir), /^refs\/heads\/fix-/u)
  const rewritten = clone()
  git(rewritten.dir, "push", "-q", "-u", "origin", "HEAD")
  git(rewritten.dir, "commit", "-q", "--amend", "-m", "reworded")
  assert.match(await runs(rewritten.dir), /^refs\/heads\/work-/u)
})

test("a card that says not to push is quoted and gets no command", async () => {
  const { dir } = clone()
  const [entry] = await look(dir, { note: "Ari: don't push this until Thursday." })
  assert.equal(entry.held, "Ari: don't push this until Thursday.")
  assert.equal(entry.push_command, undefined)
  assert.match(unpushedLines([entry]).join("\n"), /says not to push: "Ari: don't push this until Thursday\."/u)
})

test("only lines that keep the work local count as told not to push", () => {
  for (const line of ["No push until the read is done", "Do not push.", "Commit without pushing", "Local-only for now", "Keep this branch local.", "Finish as a local handoff"]) assert.equal(pushHold(line), line)
  for (const line of ["Never push to main", "Don't push straight to `main`", "Never push --force", "do not push directly to the default branch", "Not pushed yet", "Keep the local copy of the log", "Push at the first commit"]) assert.equal(pushHold(line), null, line)
})

test("the time limit leaves out what isn't known yet", async () => {
  const { dir } = clone()
  const stuck = () => new Promise((resolve) => { setTimeout(resolve, 500, null) })
  assert.deepEqual(await unpushedWork([{ name: "t/fix", slug: "fix", body: body([dir]) }], { git: stuck, budgetMs: 10 }), [])
})

test("task_update and session start say it for an open card", async () => {
  const { dir } = clone()
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "fix", title: "T", body: body([dir]), repos: [] } })
  const update = () => task_update({ deskRoot: root, input: { track: "t", slug: "fix", note: "waiting for a read" } })
  const answer = await update()
  assert.equal(answer.unpushed_commits[0].worktree, dir)
  assert.equal(answer.unpushed_commits[0].commits, 1)
  assert.match(answer.unpushed_note, /on this machine only/u)

  let asked
  const started = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh: async () => ({ code: 1, stdout: "", stderr: "" }), jq: async () => ({ code: 0, stdout: "jq-1.7\n", stderr: "" }),
    syncFn: async () => ({ state: "synced" }), repoFn: () => ({ states: [], pending: [] }),
    unpushedFn: async (cards) => { asked = cards; return unpushedWork(cards, BUDGET) },
  })
  assert.match(formatBootText(started), /Commits on this machine only[^\n]*\n- t\/fix: 1 commit on work in .*Push: `git -C /u)
  assert.deepEqual(asked.map((card) => card.name), ["t/fix"])

  git(dir, "push", "-q", "-u", "origin", "HEAD")
  assert.equal((await update()).unpushed_commits, undefined)
})
