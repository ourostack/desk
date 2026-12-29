// Commits in a card's worktrees that no remote has: named by session start with the command that pushes them, and not when Desk can't be sure.

import { test, after } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { pushHold, unpushedAnswer, unpushedLines, unpushedWork } from "../../../../../plugins/desk/mcp/src/desk/unpushed-work.js"
import { shellQuote } from "../../../../../plugins/desk/mcp/src/desk/resources.js"
import { bootOnce, unpushedLastWait } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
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
  git(content.dir, "checkout", "-q", "main")
  writeFileSync(path.join(content.dir, "work-0.txt"), "changed since\n")
  git(content.dir, "commit", "-q", "-am", "same lines again")
  git(content.dir, "push", "-q", "origin", "main")
  git(content.dir, "checkout", "-q", "work")
  assert.deepEqual(await look(content.dir), [], "main changed the same lines after the merge, so the content can't be compared")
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

test("the command follows where the branch is set to push, and there is none when several remotes could take it", async () => {
  const { remote, dir } = clone()
  const command = async () => (await look(dir))[0].push_command
  git(dir, "branch", "-q", "-m", "local-name")
  git(dir, "push", "-q", "-u", "origin", "HEAD:refs/heads/user/fix")
  commit(dir, "more")
  assert.equal(await command(), `git -C ${shellQuote(dir)} push origin HEAD:refs/heads/user/fix`)

  git(dir, "checkout", "-q", "-b", "from-parent", "origin/main")
  commit(dir, "for the fork")
  git(dir, "remote", "add", "fork", `${remote}/../remote.git`)
  const [entry] = await look(dir)
  assert.deepEqual([entry.branch, entry.push_command, entry.held], ["from-parent", undefined, undefined])
  assert.match(unpushedLines([entry]).join("\n"), /machine only:\n.*Desk can't tell which repository takes it/u)
  git(dir, "config", "remote.pushDefault", "fork")
  assert.equal(await command(), `git -C ${shellQuote(dir)} push -u fork HEAD`)
  git(dir, "config", "branch.from-parent.pushRemote", "origin")
  assert.equal(await command(), `git -C ${shellQuote(dir)} push -u origin HEAD`)
})

test("a remote that pushes somewhere else is read there", async () => {
  const { dir } = clone()
  const fork = path.join(path.dirname(dir), "fork.git")
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", fork])
  git(dir, "remote", "set-url", "--push", "origin", fork)
  git(dir, "push", "-q", "origin", "HEAD:refs/heads/work")
  git(dir, "update-ref", "-d", "refs/remotes/origin/work")
  assert.deepEqual(await look(dir), [])
  git(dir, "commit", "-q", "--amend", "-m", "reworded")
  const [{ push_command: command }] = await look(dir)
  assert.match(command, /HEAD:refs\/heads\/work-/u)
})

test("a remote that pushes to several places is read at each, and gets no command", async () => {
  const { remote, dir } = clone()
  const mirror = path.join(path.dirname(dir), "mirror.git")
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", mirror])
  git(dir, "remote", "set-url", "--add", "--push", "origin", remote)
  git(dir, "remote", "set-url", "--add", "--push", "origin", mirror)
  const [entry] = await look(dir)
  assert.deepEqual([entry.commits, entry.push_command], [1, undefined])
  git(dir, "push", "-q", mirror, "HEAD:refs/heads/work")
  assert.deepEqual(await look(dir), [])
})

test("an address Git rewrites is rewritten once", async () => {
  const { remote, dir } = clone()
  // The rewritten address starts with the short one, so a second rewrite would lead nowhere.
  const at = path.dirname(remote)
  git(dir, "config", `url.${at}/remote.insteadOf`, `${at}/rem`)
  git(dir, "remote", "set-url", "origin", `${at}/rem.git`)
  const [{ push_command: command }] = await look(dir)
  assert.equal(command, `git -C ${shellQuote(dir)} push -u origin HEAD`)
})

test("commits are named without a command when Git would rewrite the push address a second time, so another repository would be read", async () => {
  const { remote, dir } = clone()
  const at = path.dirname(remote)
  for (const name of ["pushed", "elsewhere"]) execFileSync("git", ["init", "-q", "--bare", "-b", "main", path.join(at, `${name}.git`)])
  git(dir, "config", `url.${at}/pushed.pushInsteadOf`, `${at}/remote`)
  const [{ push_command: command }] = await look(dir)
  assert.equal(command, `git -C ${shellQuote(dir)} push -u origin HEAD`)
  git(dir, "config", `url.${at}/elsewhere.insteadOf`, `${at}/pushed`)
  const [entry] = await look(dir)
  assert.deepEqual([entry.commits, entry.push_command], [1, undefined])
})

test("a relative remote address is read from each worktree", async () => {
  const { remote, dir } = clone()
  const deep = path.join(path.dirname(remote), "deep")
  mkdirSync(deep)
  const other = path.join(deep, "second tree")
  git(dir, "worktree", "add", "-q", "-b", "second", other)
  commit(other, "second")
  // The same address leads the first worktree to `remote` and the second to a repository that already has its commits.
  const near = path.join(deep, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", near])
  git(dir, "push", "-q", near, "second:refs/heads/second")
  git(dir, "remote", "set-url", "origin", "../remote.git")
  const found = await look([dir, other])
  assert.deepEqual(found.map(({ worktree }) => worktree), [dir])
})

test("commits under a newer tip on the remote are not counted", async () => {
  const { remote, dir } = clone({ commits: 1 })
  git(dir, "checkout", "-q", "-b", "other")
  commit(dir, "theirs")
  git(dir, "push", "-q", remote, "HEAD:refs/heads/other")
  git(dir, "checkout", "-q", "work")
  assert.deepEqual(await look(dir), [])
  commit(dir, "mine")
  assert.equal((await look(dir))[0].commits, 1)
})

test("a hold counts from another card on the same worktree and from the reason for a pause", async () => {
  const { dir } = clone()
  const card = (name, extra) => ({ name, slug: "fix", body: body([dir]), ...extra })
  const [shared] = await unpushedWork([card("t/one"), card("t/two", { body: body([dir], { note: "Do not push." }) })], BUDGET)
  assert.deepEqual([shared.card, shared.held, shared.push_command], ["t/two", "Do not push.", undefined])
  const [spelled] = await unpushedWork([card("t/one"), card("t/two", { body: body([`${path.dirname(dir)}/./${path.basename(dir)}`], { note: "Do not push." }) })], BUDGET)
  assert.deepEqual([spelled.card, spelled.push_command], ["t/two", undefined])
  const [paused] = await unpushedWork([card("t/one", { says: "pause this, and don't push until Thursday" })], BUDGET)
  assert.equal(paused.held, "pause this, and don't push until Thursday")
})

test("a card that says not to push is quoted and gets no command", async () => {
  const { dir } = clone()
  const [entry] = await look(dir, { note: "Ari: don't push this until Thursday." })
  assert.equal(entry.held, "Ari: don't push this until Thursday.")
  assert.equal(entry.push_command, undefined)
  assert.match(unpushedLines([entry]).join("\n"), /machine only:\n.*says not to push: "Ari: don't push this until Thursday\."/u)
})

test("only lines that keep the work local count as told not to push", () => {
  for (const line of ["No push until the read is done", "Do not push.", "Commit without pushing", "Local-only for now", "Keep this branch local.", "Finish as a local handoff", "Do not commit or push", "Do not merge or push yet", "Do not open a PR or push", "Do not `git push`", "Do not **push**", "Hold the push until Thursday", "Hold off on pushing", "Wait to push until Ari reads it", "This must not be pushed", "You should not push", "We can't push", "no commits, pushes or comments", "Don't push to main or anywhere else until Ari says", "Pushing is on hold", "Do not force-push or push", "Do not push to main or to any other branch.", "Never push to main or any other protected branch until Ari says", "Never push to main or any other protected branch, or to `work`", "Don't push to main, work or release", "Never push to main and don't push `work`", "Never push to main or work",
    "The branch is finished and reviewed and everything on it passes, but this must not go anywhere, so please don't push it", "Nothing gets pushed until Ari says so", "Nobody pushes this branch until Thursday", "Pushing is forbidden until Thursday", "Not pushing this until Ari reads it", "We won't push this until Thursday", "This isn't to be pushed", "Push is blocked until Ari approves", "Push after Ari approves", "Ask Ari before pushing", "Push: not yet", "Never push to main; nor to `work`.", "Never push to main, but not to `work` either.", "No commit, push/PR or release", "| worktree:/w | t | — | keep | — | retained-with-trigger: don't push until Ari says |"]) assert.equal(pushHold(line), line, line)
  assert.equal(pushHold("Do not\npush this branch."), "Do not push this branch.")
  for (const line of ["Never push to main", "Don't push straight to `main`", "Never push --force", "do not push directly to the default branch", "Not pushed yet", "Keep the local copy of the log", "Push at the first commit", "Never force-push", "Never push by force", "Never force-push or push to main", "Never push to main or any other protected branch", "Never push to main or force-push", "Never push to main, master or any protected branch", "Don't push to `main` or other protected branches", "Hold: no new pull requests until the release is out", "No pull request yet. Push the branch.", "No pull request yet, but push the branch", "A waiting pull request doesn't hold up the push", "Don't wait to push", "Never push to main directly.", "Never push to main: open a pull request.", "Never push to main (it's protected).", "Never push to main, it deploys on merge.", "Push after every commit", "Ari has push access, not Slugger", "The no-push branch is not merged", "No hooks bypass or force pushes", "It pushes local commits first, so nothing is lost", "Pushed; it can't merge yet", "| branch:o/r#x | t | — | local only | — | removed-and-absent: gone |"]) assert.equal(pushHold(line), null, line)
})

test("a long line that says not to push is shortened", () => {
  const quoted = pushHold(`Do not push: ${"because ".repeat(40)}`)
  assert.equal(quoted.length, 200)
  assert.match(quoted, /^Do not push: because .*…$/u)
})

test("an empty remote and one whose main this clone hasn't fetched leave the commits named", async () => {
  const { remote, dir } = clone()
  const empty = path.join(path.dirname(dir), "empty.git")
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", empty])
  git(dir, "remote", "add", "empty", empty)
  git(dir, "config", "remote.pushDefault", "empty")
  const other = `${dir} other`
  execFileSync("git", ["clone", "-q", remote, other], { stdio: "ignore" })
  commit(other, "theirs")
  git(other, "push", "-q", "origin", "main")
  assert.equal((await look(dir))[0].push_command, `git -C ${shellQuote(dir)} push -u empty HEAD`)
})

test("a worktree a card lists twice is named once, with the card's hold", async () => {
  const { dir } = clone()
  const found = await look([dir, dir], { note: "Do not push." })
  assert.deepEqual(found.map(({ held }) => held), ["Do not push."])
})

test("quiet when a remote's address can't be read", async () => {
  const { dir } = clone()
  const answer = async (cwd, args) => args[1] === "get-url" ? null : git(cwd, ...args)
  assert.deepEqual(await unpushedWork([{ name: "t/fix", slug: "fix", body: body([dir]) }], { ...BUDGET, git: answer }), [])
})

test("lines past the limit are counted", () => {
  const entry = { card: "t/fix", worktree: "/w", branch: "work", commits: 2, push_command: "git push" }
  assert.match(unpushedLines([entry, entry], { shown: 1 }).join("\n"), /2 commits on work in \/w\. Push: `git push`\n- and 1 more worktree$/u)
  assert.match(unpushedLines([entry, entry, entry], { shown: 1 }).join("\n"), /\n- and 2 more worktrees$/u)
})

test("the time limit leaves out what isn't known yet", async () => {
  const { dir } = clone()
  const stuck = () => new Promise((resolve) => { setTimeout(resolve, 500, null) })
  assert.deepEqual(await unpushedWork([{ name: "t/fix", slug: "fix", body: body([dir]) }], { git: stuck, budgetMs: 10 }), [])
  const stop = new AbortController()
  const started = Date.now()
  const waiting = unpushedWork([{ name: "t/fix", slug: "fix", body: body([dir]) }], { git: () => new Promise(() => {}), budgetMs: 60_000, stop: stop.signal })
  stop.abort()
  assert.deepEqual(await waiting, [])
  assert.ok(Date.now() - started < 30_000)
  assert.deepEqual(await unpushedWork([{ name: "t/fix", slug: "fix", body: body([dir]) }], { git: () => new Promise(() => {}), stop: stop.signal }), [])
  assert.deepEqual(await unpushedWork([]), [])
})

test("the last wait at session start ends before the hook's seven seconds do, and is full once they have passed", () => {
  assert.deepEqual([0, 5000, 6000, 6500, 6999, 7000, 20_000].map(unpushedLastWait), [1500, 1500, 500, 0, 0, 1500, 1500])
})

test("session start says it for an open card", async () => {
  const { dir } = clone()
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "fix", title: "T", body: body([dir]), repos: [] } })
  const start = (unpushedFn = (cards) => unpushedWork(cards, BUDGET)) => bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh: async () => ({ code: 1, stdout: "", stderr: "" }), jq: async () => ({ code: 0, stdout: "jq-1.7\n", stderr: "" }),
    syncFn: async () => ({ state: "synced" }), repoFn: () => ({ states: [], pending: [] }),
    unpushedFn,
  })
  const started = await start()
  assert.match(formatBootText(started), /Commits on this machine only[^\n]*\n- t\/fix: 1 commit on work in .*Push: `git -C /u)

  // A remote that never answers: session start ends the wait itself.
  const stalled = await start((cards, { stop }) => new Promise((resolve) => { stop.addEventListener("abort", () => resolve([])) }))
  assert.doesNotMatch(formatBootText(stalled), /Commits on this machine only/u)
  assert.deepEqual((await start(() => { throw new Error("broken") })).unpushed_commits, [])

  const file = path.join(root, "t", "fix", "task.md")
  appendFileSync(file, `\n${"A long log line.\n".repeat(5000)}\nDo not push.\n`)
  assert.match(formatBootText(await start()), /says not to push: "Do not push\."/u)

  git(dir, "push", "-q", "-u", "origin", "HEAD")
  assert.doesNotMatch(formatBootText(await start()), /Commits on this machine only/u)
})

test("no command goes to a branch other people share", async () => {
  const { dir } = clone()
  const target = async (options) => (await look(dir, options))[0].push_command.match(/ (HEAD\S*?)'?$/u)[1]
  // `work` tracks a shared branch, which says where it was cut from.
  for (const shared of ["release/2.0", "develop", "staging"]) {
    git(dir, "push", "-q", "origin", `origin/main:refs/heads/${shared}`)
    git(dir, "fetch", "-q")
    git(dir, "branch", "-q", `--set-upstream-to=origin/${shared}`)
    assert.equal(await target({ note: "Never push to main or any other protected branch." }), "HEAD")
  }
  // `main` is shared where the default is another branch, and so is a release branch checked out here.
  git(path.join(dir, "..", "remote.git"), "symbolic-ref", "HEAD", "refs/heads/develop")
  for (const name of ["main", "release/2.0"]) {
    git(dir, "checkout", "-q", "-B", name, "work")
    assert.match(await target({ note: "Never push to main." }), /^HEAD:refs\/heads\/fix-[0-9a-f]{8}$/u)
  }
})

test("a tag with the branch's name and an upstream that is a pull request don't change where the push goes", async () => {
  const { dir } = clone()
  const expected = `git -C ${shellQuote(dir)} push -u origin HEAD`
  git(dir, "tag", "work")
  const [tagged] = await look(dir)
  assert.deepEqual([tagged.branch, tagged.push_command], ["work", expected])
  git(dir, "config", "branch.work.remote", "origin")
  git(dir, "config", "branch.work.merge", "refs/pull/12/head")
  assert.equal((await look(dir))[0].push_command, expected)
})

test("a branch set up by a fork's address is read there, and gets no command", async () => {
  const { dir } = clone()
  const fork = path.join(path.dirname(dir), "fork.git")
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", fork])
  git(dir, "config", "branch.work.remote", fork)
  git(dir, "config", "branch.work.merge", "refs/heads/theirs")
  const [entry] = await look(dir)
  assert.deepEqual([entry.commits, entry.push_command], [1, undefined])
  git(dir, "push", "-q", fork, "HEAD:refs/heads/theirs")
  assert.deepEqual(await look(dir), [])
  git(dir, "config", "branch.work.remote", path.join(path.dirname(dir), "gone.git"))
  assert.deepEqual(await look(dir), [])
})

test("a remote reached over SSH is read with the ssh the repository or the environment names", { skip: process.platform === "win32" }, async () => {
  const { remote, dir } = clone()
  const log = path.join(path.dirname(dir), "ssh.log")
  const script = path.join(path.dirname(dir), "own ssh")
  writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${shellQuote(log)}\nexec git-upload-pack ${shellQuote(remote)}\n`, { mode: 0o755 })
  git(dir, "remote", "set-url", "origin", "git@example.invalid:o/r.git")
  const run = async (env) => (await unpushedWork([{ name: "t/fix", slug: "fix", body: body([dir]) }], { ...BUDGET, env: { ...process.env, ...env } }))[0]?.commits
  assert.equal(await run({ GIT_SSH_COMMAND: "", GIT_SSH: script }), 1)
  git(dir, "config", "core.sshCommand", `${shellQuote(script)} -F own`)
  assert.equal(await run({ GIT_SSH_COMMAND: "", GIT_SSH: "/nonexistent/ssh" }), 1)
  assert.equal(await run({ GIT_SSH_COMMAND: `${shellQuote(script)} -F env` }), 1)
  const calls = readFileSync(log, "utf8")
  for (const part of ["-o BatchMode=yes", "-F own -o BatchMode=yes", "-F env -o BatchMode=yes"]) assert.ok(calls.includes(part), `${part} in ${calls}`)
})

test("task_update says it for an open card on every call, until the commits are on a remote", async () => {
  const { dir } = clone()
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "fix", title: "Fix it", body: body([dir]), repos: [] } })
  const update = (input = {}) => task_update({ deskRoot: root, input: { track: "t", slug: "fix", note: "waiting for a read", ...input } })
  for (let call = 0; call < 2; call += 1) {
    const answer = await update()
    assert.deepEqual(answer.unpushed_commits.map(({ worktree, commits }) => [worktree, commits]), [[dir, 1]])
    assert.match(answer.unpushed_note, /on this machine only\. Run each `push_command` now/u)
  }
  git(dir, "push", "-q", "origin", "HEAD")
  assert.equal((await update()).unpushed_commits, undefined)
})

test("task_update's note fits what it found", () => {
  const entry = { card: "t/fix", worktree: "/w", branch: "b", commits: 1 }
  assert.deepEqual(unpushedAnswer([]), {})
  const held = unpushedAnswer([{ ...entry, held: "Do not push." }])
  assert.deepEqual(held.unpushed_commits, [{ worktree: "/w", branch: "b", commits: 1, held: "Do not push." }])
  assert.match(held.unpushed_note, /leave those here if that line says not to push\.$/u)
  assert.match(unpushedAnswer([entry]).unpushed_note, /only\. Where there is no command/u)
})
