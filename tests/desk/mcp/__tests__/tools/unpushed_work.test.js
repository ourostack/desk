// Commits in a card's worktrees that no remote has: named by session start with the command that pushes them, and not when Desk can't be sure.

import { test, after } from "node:test"
import { strict as assert } from "node:assert"
import { execFile, execFileSync } from "node:child_process"
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { pushMentions, unpushedLines, unpushedWork } from "../../../../../plugins/desk/mcp/src/desk/unpushed-work.js"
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
/** A Git that answers as the real one does, except where `fails` says it can't. */
const gitExcept = (fails) => (cwd, args, timeout, { input = "" } = {}) => fails(cwd, args) ? Promise.resolve(null) : new Promise((resolve) => {
  const child = execFile("git", ["-C", cwd, ...args], (error, stdout) => resolve(error ? null : stdout.trim()))
  child.stdin.on("error", () => {})
  child.stdin.end(input)
})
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
  const [other] = await look(dir)
  assert.deepEqual([other.tracks, other.push_command], ["origin/user/fix", undefined])
  assert.match(unpushedLines([other]).join("\n"), /Push to origin\/user\/fix if this task made that branch, otherwise to a new one\./u)

  git(dir, "checkout", "-q", "-b", "from-parent", "origin/main")
  commit(dir, "for the fork")
  git(dir, "remote", "add", "fork", `${remote}/../remote.git`)
  const [entry] = await look(dir)
  assert.deepEqual([entry.branch, entry.push_command, entry.held], ["from-parent", undefined, undefined])
  assert.match(unpushedLines([entry]).join("\n"), /machine only:\n.*Push to the repository its pull request will come from, which Desk can't tell\./u)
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
  // Git rewrites an address by its first characters, so on Windows both must use the same slash.
  const at = path.dirname(remote).replaceAll(path.sep, "/")
  for (const name of ["pushed", "elsewhere"]) execFileSync("git", ["init", "-q", "--bare", "-b", "main", path.join(at, `${name}.git`)])
  git(dir, "remote", "set-url", "origin", `${at}/remote.git`)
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

test("every card on the worktree has a say", async () => {
  const { dir } = clone()
  const card = (name, extra) => ({ name, slug: "fix", body: body([dir]), ...extra })
  const respelled = body([`${path.dirname(dir)}/./${path.basename(dir)}`], { note: "Do not push." })
  const [shared] = await unpushedWork([card("t/one"), card("t/two", { body: respelled })], BUDGET)
  assert.deepEqual([shared.card, shared.read_first, shared.push_command], ["t/one", { cards: ["t/two"], lines: 1 }, undefined])
  const [both] = await unpushedWork([card("t/one", { body: body([dir, dir], { note: "Pushed the first half." }) }), card("t/two", { body: respelled })], BUDGET)
  assert.deepEqual(both.read_first, { cards: ["t/one", "t/two"], lines: 2 })
  assert.match(unpushedLines([both]).join("\n"), /read what t\/one and t\/two say about it \(2 lines mention pushing/u)
})

test("a card that mentions pushing gets no command, and its agent is told to read it", async () => {
  const { dir } = clone()
  const [entry] = await look(dir, { note: "Ari: once I've read it, push this." })
  assert.equal(entry.push_command, undefined)
  assert.match(unpushedLines([entry]).join("\n"), /machine only:\n.*Before you push, read what t\/fix says about it \(1 line mentions pushing, publishing or where the work may be\)\. Unless that says not to, push to a branch of its own\.$/u)
})

test("a refusal is noticed however it is worded, wrapped or placed", () => {
  for (const text of ["Do not push.", "Once Ari approves, push the branch.", "Push pending Ari's review.", "Leave this branch unpushed.", "Pushing is prohibited.", "Only Ari pushes this branch.", "Do not auto-push.", "Do not\n**push** this branch.", "> Do not\n> push this branch.", "Don't publish this yet.", "Local-only for now", "local\nonly", "Finish as a local handoff", "Keep this branch local because it has customer data.", "Keep all of this\nwork local.", "Staying local until Ari has read it.", "Keep the v2.0 branch local.", "This branch is local until Ari has read it.", "Must be local.", "Local work only.", "Keep it all locally.", "Keep these commits on this machine.", "Nothing leaves this Mac.", "Don't send this to GitHub yet.", "Do not upload this branch.", "Keep this work **local**.", "Keep this branch `local`.", "**Local** only.", "Keep it local and don't open a PR.", "Keep this local while Ari reviews it.", "Keep it local — Ari reads first.", "Keep this local (customer data).", "It is local pending a review.", "Just commit locally for now."]) assert.equal(pushMentions(text), 1, text)
  assert.equal(pushMentions("Never push to main.\nTests pass locally.\nDo not push or publish."), 2)
  assert.equal(pushMentions("Do not push or publish.\nTests pass."), 1)
  assert.equal(pushMentions("Tests pass on the local simulator. Merge after the review."), 0)
  const started = process.cpuUsage().user
  for (const words of ["ask before ", "keep it held ", "keep ", "local "]) pushMentions(words.repeat(5000))
  assert.equal(pushMentions("Pushed.\n".repeat(200_000)), 200_000)
  assert.ok(process.cpuUsage().user - started < 1_000_000, "long lines are quick to read")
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
  assert.deepEqual(found.map(({ read_first: first }) => first), [{ cards: ["t/fix"], lines: 1 }])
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
  assert.match(formatBootText(await start()), /Before you push, read what t\/fix says about it \(1 line/u)

  git(dir, "push", "-q", "-u", "origin", "HEAD")
  assert.doesNotMatch(formatBootText(await start()), /Commits on this machine only/u)
})

test("no command goes to a branch other people share", async () => {
  const { dir } = clone()
  const target = async () => (await look(dir))[0].push_command.match(/ (HEAD\S*?)'?$/u)[1]
  // `work` tracks a shared branch, which says where it was cut from.
  for (const shared of ["release/2.0", "develop", "next", "uat", "stable/5.0.x", "v2", "REL_17_STABLE"]) {
    git(dir, "push", "-q", "origin", `origin/main:refs/heads/${shared}`)
    git(dir, "fetch", "-q")
    git(dir, "branch", "-q", `--set-upstream-to=origin/${shared}`)
    assert.equal(await target(), "HEAD")
  }
  // A teammate's branch can't be told from this task's own, so it is named and no command goes to it.
  git(dir, "push", "-q", "origin", "origin/main:refs/heads/ari/other-work")
  git(dir, "fetch", "-q")
  git(dir, "branch", "-q", "--set-upstream-to=origin/ari/other-work")
  const [theirs] = await look(dir)
  assert.deepEqual([theirs.tracks, theirs.push_command], ["origin/ari/other-work", undefined])
  // `main` is shared where the default is another branch, and so is a release branch checked out here.
  git(path.join(dir, "..", "remote.git"), "symbolic-ref", "HEAD", "refs/heads/develop")
  for (const name of ["main", "release/2.0"]) {
    git(dir, "checkout", "-q", "-B", name, "work")
    assert.match(await target(), /^HEAD:refs\/heads\/fix-[0-9a-f]{8}$/u)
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

test("no command names another repository than the address the branch is set to push to", async () => {
  const { dir } = clone({ commits: 0 })
  const fork = path.join(path.dirname(dir), "fork.git")
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", fork])
  git(dir, "push", "-q", "-u", "origin", "HEAD")
  commit(dir, "more")
  git(dir, "config", "branch.work.pushRemote", fork)
  const seen = async () => (await look(dir)).map((entry) => [entry.commits, entry.push_command])
  assert.deepEqual(await seen(), [[1, undefined]])
  git(dir, "config", "branch.work.remote", fork)
  git(dir, "config", "remote.pushDefault", "origin")
  assert.deepEqual(await seen(), [[1, undefined]])
})

test("one clone's address rewrite doesn't answer for another clone", async () => {
  const a = clone()
  const b = clone()
  const elsewhere = path.join(path.dirname(a.dir), "elsewhere.git")
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", elsewhere])
  git(b.dir, "push", "-q", elsewhere, "HEAD:refs/heads/work")
  git(a.dir, "config", "branch.work.remote", b.remote)
  git(a.dir, "config", `url.${elsewhere}.insteadOf`, b.remote)
  for (const dirs of [[a.dir, b.dir], [b.dir, a.dir]]) assert.ok((await look(dirs)).some(({ worktree }) => worktree === b.dir))
})

test("a card that names the worktree has a say wherever it says it", async () => {
  const { dir } = clone()
  const plain = { name: "t/fix", slug: "fix", body: body([dir]) }
  const holds = async (other) => (await unpushedWork([plain, { name: "t/other", slug: "other", body: other }], BUDGET))[0].read_first
  const expected = { cards: ["t/other"], lines: 1 }
  assert.deepEqual(await holds(body([dir], { note: "Do not push.", terminal: "named transfer: t/fix" })), expected)
  assert.deepEqual(await holds(`Do not push.\n\n## Resources\n\n| What | State |\n|---|---|\n| ${dir} | open |\n`), expected)
  assert.deepEqual(await holds(body([dir]).replace("| worktree:", "| the `work` commits: do not push yet | t | — | keep | — | |\n| worktree:")), expected)
  assert.equal(await holds(`Do not push ${dir}-two.`), undefined)
  // A name is not a mention.
  const named = path.join(path.dirname(dir), "push-fix")
  git(dir, "worktree", "add", "-q", "-b", "push-fix", named)
  const rows = body([named]).replace("| worktree:", "| branch:me/site#push-fix | t | — | remove | — | |\n| worktree:")
  assert.match((await unpushedWork([{ ...plain, body: rows }], BUDGET))[0].push_command, /push -u origin HEAD$/u)
})

test("commits another card may hold back are not pushed under a branch cut from them", async () => {
  const { dir } = clone()
  const [stacked, free] = ["stacked", "free"].map((name) => path.join(path.dirname(dir), name))
  git(dir, "worktree", "add", "-q", "-b", "stacked", stacked, "work")
  git(dir, "worktree", "add", "-q", "-b", "free", free, "main")
  commit(stacked, "on top")
  commit(free, "unrelated")
  const found = await unpushedWork([{ name: "t/a", slug: "a", body: body([dir], { note: "Do not push." }) }, { name: "t/b", slug: "b", body: body([stacked]) }, { name: "t/c", slug: "c", body: body([free]) }], BUDGET)
  assert.deepEqual(found.map((entry) => [entry.card, entry.read_first?.cards, entry.push_command !== undefined]), [["t/a", ["t/a"], false], ["t/b", ["t/a"], false], ["t/c", undefined, true]])
})

test("a branch cut from held work is held where Desk has no command for it either", async () => {
  const noCommand = {
    unsettled: ({ dir }) => git(dir, "remote", "add", "fork", "../remote.git"),
    tracks: ({ dir, stacked }) => {
      git(dir, "push", "-q", "origin", "main:refs/heads/mate/x")
      git(dir, "fetch", "-q")
      git(stacked, "branch", "-q", "--set-upstream-to", "origin/mate/x")
    },
  }
  for (const [field, change] of Object.entries(noCommand)) {
    for (const [base, options, cards] of [["work", {}, ["t/a"]], ["work", { fails: true }, ["t/a"]], ["main", {}, undefined]]) {
      const { dir } = clone()
      const stacked = path.join(path.dirname(dir), "stacked")
      git(dir, "worktree", "add", "-q", "-b", "stacked", stacked, base)
      commit(stacked, "on top")
      change({ dir, stacked })
      const run = options.fails ? { git: gitExcept((cwd) => cwd === dir) } : {}
      const found = await unpushedWork([{ name: "t/a", slug: "a", body: body([dir], { note: "Do not push." }) }, { name: "t/b", slug: "b", body: body([stacked]) }], { ...BUDGET, ...run })
      const entry = found.find(({ card }) => card === "t/b")
      assert.deepEqual([entry.read_first?.cards, entry[field] !== undefined, entry.push_command], [cards, true, undefined], `${field} from ${base}`)
    }
  }
})

test("a clone that keeps its Git folder elsewhere still holds a branch cut from held work", async () => {
  const { remote, dir } = clone()
  const base = path.dirname(dir)
  const main = path.join(base, "apart")
  execFileSync("git", ["clone", "-q", "--separate-git-dir", path.join(base, "apart.git"), remote, main], { stdio: "ignore" })
  git(main, "checkout", "-q", "-b", "work")
  commit(main, "held")
  const stacked = path.join(base, "stacked")
  git(main, "worktree", "add", "-q", "-b", "stacked", stacked, "work")
  const found = await unpushedWork([{ name: "t/a", slug: "a", body: body([main], { note: "Do not push." }) }, { name: "t/b", slug: "b", body: body([stacked]) }], BUDGET)
  assert.deepEqual(found.map(({ read_first }) => read_first?.cards), [["t/a"], ["t/a"]])
})

test("many held folders are read a few at a time, and a line names only a few of their cards", async () => {
  const { dir } = clone()
  const held = Array.from({ length: 12 }, (_, index) => path.join(path.dirname(dir), `held-${index}`))
  for (const [index, place] of held.entries()) git(dir, "worktree", "add", "-q", "-b", `held-${index}`, place, "main")
  let running = 0
  let most = 0
  const real = gitExcept(() => false)
  const counting = async (cwd, ...rest) => {
    if (!cwd.includes("held-")) return real(cwd, ...rest)
    running += 1
    most = Math.max(most, running)
    const answer = await real(cwd, ...rest)
    running -= 1
    return answer
  }
  // Handed-over rows, so these folders are read only for what they hold.
  const cards = [...held.map((place, index) => ({ name: `t/h${index}`, slug: `h${index}`, body: body([place], { note: "Do not push.", terminal: "named transfer: t/x" }) })), { name: "t/b", slug: "b", body: body([dir]) }]
  const [free] = await unpushedWork(cards, { ...BUDGET, git: counting })
  assert.match(free.push_command, /push -u origin HEAD$/u)
  assert.ok(most > 0 && most <= 8, `${most} at once`)
  const [unread] = await unpushedWork(cards, { ...BUDGET, git: gitExcept((cwd) => cwd.includes("held-")) })
  assert.equal(unread.read_first.cards.length, 12)
  const line = unpushedLines([unread]).join("\n")
  assert.match(line, /Don't push yet: Desk couldn't check .* 12 cards may say not to .* Read every open card that lists a folder shown by `git -C .* worktree list`/u)
  assert.ok(line.length < 700, `${line.length} characters`)
  const some = await unpushedWork([...cards.slice(0, 6), cards.at(-1)], { ...BUDGET, git: gitExcept((cwd) => cwd.includes("held-")) })
  assert.match(unpushedLines(some).join("\n"), /read what t\/h0 and t\/h1 and t\/h2 and t\/h3 and t\/h4 and t\/h5 say about it .* Desk couldn't check/u)
})

test("a held folder that doesn't answer costs other worktrees their command, not their place in the list", async () => {
  const { dir } = clone()
  const others = Array.from({ length: 6 }, (_, index) => path.join(path.dirname(dir), `other-${index}`))
  for (const [index, place] of others.entries()) {
    git(dir, "worktree", "add", "-q", "-b", `other-${index}`, place, "main")
    commit(place, `own ${index}`)
  }
  const real = gitExcept(() => false)
  const stalled = (cwd, ...rest) => cwd === dir ? new Promise(() => {}) : real(cwd, ...rest)
  const cards = [{ name: "t/a", slug: "a", body: body([dir], { note: "Do not push.", terminal: "named transfer: t/x" }) }, { name: "t/b", slug: "b", body: body(others) }]
  const found = await unpushedWork(cards, { budgetMs: 8_000, git: stalled })
  assert.deepEqual(found.map((entry) => [entry.read_first?.cards, entry.read_first?.unread]), others.map(() => [["t/a"], true]))
  const throwing = (cwd, ...rest) => cwd === dir ? Promise.reject(new Error("no Git")) : real(cwd, ...rest)
  assert.equal((await unpushedWork(cards, { ...BUDGET, git: throwing })).filter((entry) => entry.read_first?.unread).length, 6)
})

test("no command when the current branch can't be read", async () => {
  const { dir } = clone()
  const [entry] = await unpushedWork([{ name: "t/fix", slug: "fix", body: body([dir]) }], { ...BUDGET, git: gitExcept((_cwd, args) => args.includes("--symbolic-full-name")) })
  assert.deepEqual([entry.branch, entry.unsettled, entry.push_command], ["a branch Desk couldn't read", true, undefined])
})

test("quiet when a remote may hold the commits under a tip this clone hasn't fetched", async () => {
  // Someone adds to the branch on the remote, and it is merged by squash and deleted before this clone fetches that.
  const merged = clone()
  git(merged.dir, "push", "-q", "-u", "origin", "HEAD")
  const other = `${merged.dir} other`
  execFileSync("git", ["clone", "-q", "-b", "work", merged.remote, other], { stdio: "ignore" })
  commit(other, "added there")
  git(other, "push", "-q", "origin", "HEAD:refs/pull/7/head")
  git(other, "checkout", "-q", "main")
  git(other, "merge", "-q", "--squash", "origin/work")
  git(other, "commit", "-q", "-m", "squashed")
  writeFileSync(path.join(other, "work-0.txt"), "changed since\n")
  git(other, "commit", "-q", "-am", "same lines again")
  git(other, "push", "-q", "origin", "main")
  git(other, "push", "-q", "origin", "--delete", "work")
  commit(merged.dir, "new since")
  git(merged.dir, "fetch", "-q")
  assert.equal((await look(merged.dir))[0].commits, 1, "what was pushed is still on record here, so the new commit is known to be new")
  git(merged.dir, "reset", "-q", "--hard", "HEAD~1")
  git(merged.dir, "fetch", "-q", "--prune")
  assert.deepEqual(await look(merged.dir), [])

  const { remote, dir } = clone()
  const fork = path.join(path.dirname(dir), "fork.git")
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", fork])
  const ahead = `${dir} other`
  execFileSync("git", ["clone", "-q", dir, ahead], { stdio: "ignore" })
  commit(ahead, "newer")
  git(ahead, "push", "-q", remote, "HEAD:refs/heads/work")
  git(dir, "remote", "add", "fork", fork)
  assert.deepEqual(await look(dir), [])
  git(dir, "config", "remote.pushDefault", "fork")
  assert.deepEqual(await look(dir), [])
})

test("an agent is told when the repository isn't settled, whether or not the card mentions pushing", async () => {
  const { dir } = clone()
  git(dir, "remote", "add", "fork", "../remote.git")
  for (const note of ["", "Pushed the first half."]) assert.match(unpushedLines(await look(dir, { note })).join("\n"), /push to the repository its pull request will come from, which Desk can't tell\.$/iu)
})

test("a teammate's branch checked out directly gets no command, and this task's own does", async () => {
  const { dir } = clone()
  git(dir, "commit", "-q", "--amend", "--no-edit", "--author", "Mate <mate@example.invalid>")
  git(dir, "push", "-q", "-u", "origin", "HEAD")
  commit(dir, "mine")
  const [entry] = await look(dir)
  assert.deepEqual([entry.tracks, entry.push_command], ["origin/work", undefined])
  const own = clone()
  git(own.dir, "push", "-q", "-u", "origin", "HEAD")
  commit(own.dir, "more")
  assert.match((await look(own.dir))[0].push_command, /push -u origin HEAD$/u)
})

test("an alias on the remote doesn't hide its default branch", async () => {
  const { remote, dir } = clone({ commits: 0 })
  git(dir, "push", "-q", "origin", "HEAD:refs/heads/mainline", "HEAD:refs/heads/side")
  git(remote, "symbolic-ref", "HEAD", "refs/heads/mainline")
  git(remote, "symbolic-ref", "refs/heads/zz", "refs/heads/side")
  git(dir, "fetch", "-q")
  git(dir, "checkout", "-q", "mainline")
  commit(dir, "on the default")
  assert.match((await look(dir))[0].push_command, /HEAD:refs\/heads\/fix-/u)
})

test("commits a held folder had when a branch was cut from them stay held, whatever that folder does since", async () => {
  const commandFor = async (change, { terminal = "", git: run } = {}) => {
    const { remote, dir } = clone()
    const stacked = path.join(path.dirname(dir), "stacked")
    git(dir, "worktree", "add", "-q", "-b", "stacked", stacked, "work")
    commit(stacked, "on top")
    change?.({ remote, dir })
    const found = await unpushedWork([{ name: "t/a", slug: "a", body: body([dir], { note: "Do not push.", terminal }) }, { name: "t/b", slug: "b", body: body([stacked]) }], { ...BUDGET, ...run?.(dir) })
    const entry = found.find(({ card }) => card === "t/b")
    return [entry.read_first?.cards, entry.push_command]
  }
  const held = [["t/a"], undefined]
  assert.deepEqual(await commandFor(({ dir }) => git(dir, "commit", "-q", "--amend", "-m", "reworded")), held)
  assert.deepEqual(await commandFor(({ dir }) => git(dir, "checkout", "-q", "main")), held)
  assert.deepEqual(await commandFor(undefined, { terminal: "named transfer: t/b" }), held)
  assert.deepEqual(await commandFor(({ remote, dir }) => {
    const other = `${dir} other`
    execFileSync("git", ["clone", "-q", remote, other], { stdio: "ignore" })
    git(other, "checkout", "-q", "-b", "work")
    commit(other, "theirs")
    git(other, "push", "-q", "origin", "work")
  }), held)
  // One that is too slow to read, and one that can't be read.
  const answering = (slow) => (dir) => ({ budgetMs: 8_000, git: (cwd, args, timeout, { input = "" } = {}) => cwd === dir ? slow() : new Promise((resolve) => {
    const child = execFile("git", ["-C", cwd, ...args], (error, stdout) => resolve(error ? null : stdout.trim()))
    child.stdin.on("error", () => {})
    child.stdin.end(input)
  }) })
  assert.deepEqual(await commandFor(undefined, { git: answering(() => new Promise(() => {})) }), held)
  assert.deepEqual(await commandFor(undefined, { git: answering(async () => null) }), held)
})

test("whose branch it is depends on the authors of the unpushed commits, not of what was merged in", async () => {
  for (const [author, tracks] of [["Mate <mate@example.invalid>", "origin/work"], ["T <t@example.invalid>", undefined]]) {
    const { dir } = clone()
    git(dir, "commit", "-q", "--amend", "--no-edit", "--author", author)
    git(dir, "push", "-q", "-u", "origin", "HEAD")
    commit(dir, "mine")
    git(dir, "checkout", "-q", "main")
    commit(dir, "on main")
    git(dir, "commit", "-q", "--amend", "--no-edit", "--author", "Mate <mate@example.invalid>", "--date", "2035-01-01T00:00:00Z")
    git(dir, "push", "-q", "origin", "main")
    git(dir, "checkout", "-q", "work")
    git(dir, "merge", "-q", "--no-edit", "main")
    const [entry] = await look(dir)
    assert.deepEqual([entry.commits, entry.tracks, entry.push_command === undefined], [2, tracks, tracks !== undefined])
  }
})

test("no command when a setting that decides where the push goes can't be read", async () => {
  const { dir } = clone()
  const failing = (cwd, args, timeout, { input = "" } = {}) => new Promise((resolve) => {
    if (args.includes("branch.work.pushRemote")) return resolve(null)
    const child = execFile("git", ["-C", cwd, ...args], (error, stdout) => resolve(error ? null : stdout.trim()))
    child.stdin.on("error", () => {})
    child.stdin.end(input)
  })
  const [entry] = await unpushedWork([{ name: "t/fix", slug: "fix", body: body([dir]) }], { ...BUDGET, git: failing })
  assert.deepEqual([entry.unsettled, entry.push_command], [true, undefined])
})

test("a card that writes the folder from the home folder has a say", async () => {
  const { dir } = clone()
  const cards = (text) => [{ name: "t/fix", slug: "fix", body: body([dir]) }, { name: "t/other", slug: "other", body: text }]
  const env = { ...process.env, HOME: path.dirname(dir) }
  assert.deepEqual((await unpushedWork(cards("Do not push ~/work tree yet."), { ...BUDGET, env }))[0].read_first, { cards: ["t/other"], lines: 1 })
  assert.equal((await unpushedWork(cards("Do not push ~/work tree-two."), { ...BUDGET, env }))[0].read_first, undefined)
  // Windows sets no HOME.
  const { HOME: _, ...homeless } = process.env
  assert.deepEqual((await unpushedWork(cards(`Do not push ${dir} yet.`), { ...BUDGET, env: homeless }))[0].read_first, { cards: ["t/other"], lines: 1 })
})

test("a hold counts however its card writes the folder, and a folder's own name is never a hold", async () => {
  const { dir } = clone()
  const base = path.dirname(dir)
  const linked = path.join(scratch, "linked home")
  symlinkSync(base, linked, "junction")
  const first = async (text, { HOME = base, at = dir } = {}) => (await unpushedWork([{ name: "t/fix", slug: "fix", body: body([at]) }, { name: "t/other", slug: "other", body: text }], { ...BUDGET, env: { ...process.env, HOME } }))[0].read_first
  const held = { cards: ["t/other"], lines: 1 }
  const slashes = dir.replaceAll(path.sep, "/")
  for (const written of [dir, slashes, dir.toUpperCase(), "~/work tree", `~${path.sep}work tree`, `_${dir}_`, `**${slashes}**`]) {
    assert.deepEqual(await first(`Do not push ${written}.`), held, written)
    assert.deepEqual(await first(`_Do not push ${written}._`), held, `_${written}._`)
    for (const other of ["_two", ".two", "-two"]) assert.equal(await first(`_Do not push ${written.replace(/[_*]+$/u, "")}${other}._`), undefined, `${written}${other}`)
  }
  for (const HOME of [`${base}${path.sep}`, base.toUpperCase(), linked, path.join(scratch, "no such home")]) {
    assert.deepEqual(await first("Do not push ~/work tree."), held)
    const found = await first("Do not push ~/work tree.", { HOME })
    assert.deepEqual(found, HOME.endsWith("no such home") ? undefined : held, HOME)
  }
  assert.deepEqual(await first(`Do not push ${path.join(linked, "work tree")}.`, { HOME: linked }), held)
  assert.deepEqual(await first(`Do not push ${dir.replace(/^\/private(?=\/)/u, "")}.`), held)
  const named = path.join(base, "push-fix")
  git(dir, "worktree", "add", "-q", "-b", "named", named, "main")
  commit(named, "named")
  assert.equal(await first("Look at ~/push-fix.", { at: named }), undefined)
  assert.deepEqual(await first("Look at ~/push-fix. Do not push.", { at: named }), held)
  const site = path.join(base, "site")
  const sitePush = path.join(base, "site-push-fix")
  for (const at of [site, sitePush]) {
    git(dir, "worktree", "add", "-q", "-b", path.basename(at), at, "main")
    commit(at, path.basename(at))
  }
  const both = await unpushedWork([{ name: "t/fix", slug: "fix", body: body([site, sitePush]) }, { name: "t/other", slug: "other", body: "Look at ~/site-push-fix." }], { ...BUDGET, env: { ...process.env, HOME: base } })
  assert.deepEqual(both.map(({ worktree, read_first: read }) => [worktree, read]), [[site, undefined], [sitePush, undefined]])
})

test("a held folder that answers after the time is up changes nothing, and its card is still read first", async () => {
  const { dir } = clone()
  const free = path.join(path.dirname(dir), "free")
  git(dir, "worktree", "add", "-q", "-b", "free", free, "main")
  commit(free, "unrelated")
  const stop = new AbortController()
  const real = gitExcept(() => false)
  const late = []
  const slow = (cwd, ...rest) => cwd !== dir ? real(cwd, ...rest) : new Promise((resolve) => {
    late.push(() => resolve(""))
    stop.abort()
  })
  const cards = [{ name: "t/a", slug: "a", body: body([dir], { note: "Do not push.", terminal: "named transfer: t/x" }) }, { name: "t/b", slug: "b", body: body([free]) }]
  const found = await unpushedWork(cards, { ...BUDGET, git: slow, stop: stop.signal })
  assert.ok(late.length > 0)
  for (const answer of late) answer()
  await new Promise((resolve) => { setImmediate(resolve) })
  assert.deepEqual(found.map(({ read_first: first }) => first), [{ cards: ["t/a"], lines: 1, unread: true }])
})

test("a held folder that isn't a checkout holds nothing, and a Git that fails outright fails no session start", async () => {
  const { dir } = clone()
  const plain = path.join(path.dirname(dir), "plain folder")
  mkdirSync(plain)
  const cards = [{ name: "t/a", slug: "a", body: body([plain], { note: "Do not push." }) }, { name: "t/b", slug: "b", body: body([dir]) }]
  assert.match((await unpushedWork(cards, BUDGET))[0].push_command, /push -u origin HEAD$/u)
  assert.deepEqual(await unpushedWork(cards, { ...BUDGET, git: async () => { throw new Error("no Git") } }), [])
})

test("task_update says it for an open card on every call, until the commits are on a remote", async () => {
  const { dir } = clone()
  const root = await mkTempDeskRoot()
  const create = (slug, text) => task_create({ deskRoot: root, input: { track: "t", slug, title: slug, body: text, repos: [] } })
  await create("fix", body([dir]))
  const update = (input = {}) => task_update({ deskRoot: root, input: { track: "t", slug: "fix", note: "waiting for a read", ...input } })
  for (let call = 0; call < 2; call += 1) {
    const answer = await update()
    assert.deepEqual(answer.unpushed_commits, [{ worktree: dir, branch: "work", commits: 1, next: `Push: \`git -C ${shellQuote(dir)} push -u origin HEAD\`` }])
    assert.match(answer.unpushed_note, /on this machine only\./u)
  }
  await create("other", body([dir], { note: "Do not push." }))
  assert.match((await update()).unpushed_commits[0].next, /^Before you push, read what t\/other says about it/u)
  await task_update({ deskRoot: root, input: { track: "t", slug: "other", status: "cancelled", note: "not needed" } })
  assert.match((await update()).unpushed_commits[0].next, /^Push: /u)
  git(dir, "push", "-q", "origin", "HEAD")
  const pushed = await update()
  assert.deepEqual([pushed.unpushed_commits, pushed.unpushed_note], [undefined, undefined])
})

test("task_update reads the whole card and every other card session start would, wherever the updated one is", async () => {
  const setUp = async () => {
    const { dir } = clone()
    const root = await mkTempDeskRoot()
    await task_create({ deskRoot: root, input: { track: "t", slug: "fix", title: "fix", body: body([dir]), repos: [] } })
    return { dir, root, next: async (input = {}) => (await task_update({ deskRoot: root, input: { track: "t", slug: "fix", note: "waiting", ...input } })).unpushed_commits?.[0].next }
  }
  const field = await setUp()
  assert.match(await field.next({ frontmatter: { publication: "Do not push until Sam says so" } }), /^Before you push, read what t\/fix says/u)

  const paused = await setUp()
  assert.match(await paused.next({ status: "paused", pause_reason: { operator_words: "Pause this, and don't push until Thursday." } }), /^Before you push, read what t\/fix says/u)

  const archived = await setUp()
  await task_create({ deskRoot: archived.root, input: { track: "t", slug: "other", title: "other", body: body([archived.dir], { note: "Do not push." }), repos: [] } })
  mkdirSync(path.join(archived.root, "t", "_archive"))
  renameSync(path.join(archived.root, "t", "fix"), path.join(archived.root, "t", "_archive", "fix"))
  assert.match(await archived.next(), /^Before you push, read what t\/other says/u)

  const member = await setUp()
  await task_create({ deskRoot: member.root, person: "sam", input: { track: "t", slug: "theirs", title: "theirs", body: body([member.dir], { note: "Do not push." }), repos: [] } })
  assert.match(await member.next(), /^Before you push, read what t\/theirs says/u)

  // A Crew member's own update reads their other cards, and a folder with no card in it stops nothing.
  const crew = { ...clone(), root: await mkTempDeskRoot() }
  const own = (slug, text) => task_create({ deskRoot: crew.root, person: "sam", input: { track: "t", slug, title: slug, body: text, repos: [] } })
  await own("fix", body([crew.dir]))
  mkdirSync(path.join(crew.root, "desks", "sam", "t", "no-card"))
  const samUpdates = async () => (await task_update({ deskRoot: crew.root, person: "sam", input: { track: "t", slug: "fix", note: "waiting" } })).unpushed_commits?.[0].next
  assert.match(await samUpdates(), /^Push: /u)
  await own("other", body([crew.dir], { note: "Do not push." }))
  assert.match(await samUpdates(), /^Before you push, read what t\/other says/u)

  const cancelled = await setUp()
  assert.equal(await cancelled.next({ status: "cancelled" }), undefined)
})

test("an update waits for a remote that doesn't answer once, not every time", { skip: process.platform === "win32" }, async () => {
  const { dir } = clone()
  const root = await mkTempDeskRoot()
  git(dir, "remote", "set-url", "origin", "ssh://example.invalid/r.git")
  const slow = path.join(path.dirname(dir), "slow-ssh")
  writeFileSync(slow, "#!/bin/sh\nexec sleep 8\n", { mode: 0o755 })
  await task_create({ deskRoot: root, input: { track: "t", slug: "fix", title: "fix", body: body([dir]), repos: [] } })
  const env = { ...process.env, GIT_SSH_COMMAND: shellQuote(slow) }
  const took = async () => {
    const started = Date.now()
    assert.equal((await task_update({ deskRoot: root, env, input: { track: "t", slug: "fix", note: "waiting" } })).unpushed_commits, undefined)
    return Date.now() - started
  }
  assert.ok(await took() >= 4_900)
  assert.ok(await took() < 5_000)
})

test("a Git that fails outright fails no update", async () => {
  const { dir } = clone()
  assert.deepEqual(await unpushedWork([{ name: "t/fix", slug: "fix", body: body([dir]) }], { ...BUDGET, git: async () => { throw new Error("no Git") }, others: async () => [] }), [])
})
