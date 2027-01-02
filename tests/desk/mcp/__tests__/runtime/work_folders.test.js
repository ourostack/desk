import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { writeStates } from "../../../../../plugins/desk/mcp/src/runtime/poll-state.js"
import { cardName } from "../../../../../plugins/desk/mcp/src/desk/held.js"
import { noteFile, workHome } from "../../../../../plugins/desk/mcp/src/runtime/work-ready.js"
import { card, issue, pull, until, world } from "./_work_helpers.js"

const count = (text, what) => text.split(what).length - 1
const git = (cwd, ...args) => {
  const run = spawnSync("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", windowsHide: true })
  assert.equal(run.status, 0, run.stderr)
  return run.stdout.trim()
}

/** A project on a made-up remote, and folders of work on this machine, each with a clone of it. */
function machine({ env, dir }) {
  const project = path.join(dir, "project.git")
  git(dir, "init", "-q", "--bare", "-b", "main", project)
  const first = path.join(dir, "first")
  git(dir, "clone", "-q", project, first)
  // Each needs a text of its own: the same one on the same commit in the same second is the same commit.
  const commit = (at, text = "x") => { writeFileSync(path.join(at, "file"), text); git(at, "add", "-A"); git(at, "commit", "-q", "-m", text) }
  commit(first)
  git(first, "push", "-q", "origin", "HEAD:main")
  const folderOf = (id) => path.join(workHome(env), cardName(id))
  const make = (id, { clone = true } = {}) => {
    mkdirSync(folderOf(id), { recursive: true })
    writeStates(noteFile(env, id), { id })
    const at = path.join(folderOf(id), "code", "project")
    if (clone) git(dir, "clone", "-q", "--no-local", "-b", "main", project, at)
    return at
  }
  return { project, first, commit, folderOf, make, has: (id) => existsSync(folderOf(id)) }
}

test("the folder of finished work goes, and stays while something is only there or somebody works in it", async (t) => {
  const { dir, host, publish } = world({ refs: { "o/r#1": issue("o/r#1", { state: "CLOSED" }), "o/r#2": pull("o/r#2", { state: "MERGED" }), "o/r#3": issue("o/r#3") }, unsure: ["o/r#4"] })
  const done = card("x", { status: "done" })
  const names = ["clean", "unpushed", "uncommitted", "stashed", "used", "elsewhere", "borrowed", "inner", "unreachable", "broken", "behind", "bare", "rebasing", "tagged"]
  publish({ ...Object.fromEntries(names.map((name) => [name, done])), ran: card("ran", { steps: [["build", "pending", "—"]] }), "garden/_archive/old/task.md": card("old", { status: "cancelled" }), "_archive/shed/_archive/older/task.md": done, waits: card("waits", { steps: [["build", "blocked", "a person"]] }), paused: card("paused", { status: "paused" }) })
  const watched = path.join(dir, "watched")
  writeFileSync(watched, "")
  const oak = host("oak", { watch: [watched], room: ["node", "-e", "process.exit(1)"] })
  const { project, first, commit, folderOf, make, has } = machine({ env: oak.env, dir })
  const at = (name) => `home/garden/${name}`

  // Pushed for a pull request, whose branch is gone since it was merged.
  const clean = make(at("clean"))
  commit(clean, "merged")
  git(clean, "push", "-q", "origin", "HEAD:refs/pull/1/head")
  const unpushed = make(at("unpushed"))
  git(unpushed, "switch", "-q", "-c", "topic")
  commit(unpushed, "only here")
  git(unpushed, "switch", "-q", "main")
  const uncommitted = make(at("uncommitted"))
  git(uncommitted, "config", "status.showUntrackedFiles", "no")
  writeFileSync(path.join(uncommitted, "new"), "x")
  const stashed = make(at("stashed"))
  writeFileSync(path.join(stashed, "file"), "other")
  git(stashed, "stash", "-q")
  const agent = spawn(process.execPath, ["-e", "process.stdin.resume()"], { cwd: make(at("used")), stdio: ["pipe", "ignore", "ignore"] })
  t.after(() => agent.kill("SIGKILL"))
  git(make(at("elsewhere")), "worktree", "add", "-q", "--detach", path.join(dir, "tree"))
  make(at("borrowed"), { clone: false })
  git(first, "branch", "not-pushed")
  git(first, "worktree", "add", "-q", "--detach", path.join(folderOf(at("borrowed")), "tree"))
  // The only remote with its commits goes with the folder.
  const inner = make(at("inner"), { clone: false })
  git(dir, "init", "-q", "--bare", "-b", "main", path.join(folderOf(at("inner")), "copy.git"))
  git(dir, "clone", "-q", path.join(folderOf(at("inner")), "copy.git"), inner)
  commit(inner, "only here")
  git(inner, "push", "-q", "origin", "HEAD:main")
  git(make(at("unreachable")), "remote", "set-url", "origin", path.join(dir, "no-such.git"))
  // Git would take a repository above a damaged one for it.
  mkdirSync(path.join(make(at("broken"), { clone: false }), ".git"), { recursive: true })
  git(folderOf(at("broken")), "init", "-q")
  writeFileSync(path.join(folderOf(at("broken")), ".git", "info", "exclude"), "*")
  const bare = make(at("bare"), { clone: false })
  git(dir, "clone", "-q", "--bare", project, bare)
  git(bare, "worktree", "add", "-q", "--detach", path.join(bare, "tree"))
  writeFileSync(path.join(bare, "tree", "new"), "x")
  // A rebase that stopped has put the uncommitted changes where neither status nor stash shows them.
  const rebasing = make(at("rebasing"))
  commit(rebasing, "mine")
  git(rebasing, "push", "-q", "origin", "HEAD:refs/pull/2/head")
  writeFileSync(path.join(rebasing, "file"), "not committed")
  git(rebasing, "-c", "sequence.editor=echo break >", "rebase", "-q", "-i", "--autostash", "HEAD~1")
  const tagged = make(at("tagged"))
  commit(tagged, "only in a tag")
  git(tagged, "tag", "kept")
  git(tagged, "reset", "-q", "--hard", "HEAD~1")
  // The remote's main has moved on since, as it mostly has.
  make(at("behind"))
  commit(first, "later")
  git(first, "push", "-q", "origin", "HEAD:main")
  for (const id of [at("old"), "home/shed/older", at("waits"), at("paused"), at("unknown"), "other/garden/clean", "o/r#1", "o/r#2", "o/r#3", "o/r#4"]) make(id, { clone: false })
  mkdirSync(path.join(workHome(oak.env), "gone-card-000000000000", "half"), { recursive: true })
  const readOnly = path.join(folderOf(at("old")), "modules")
  mkdirSync(readOnly)
  writeFileSync(path.join(readOnly, "file"), "x")
  // A local clone shares its files with the one it came from, and their permissions too.
  const shared = path.join(dir, "shared")
  writeFileSync(shared, "x")
  chmodSync(shared, 0o444)
  linkSync(shared, path.join(readOnly, "shared"))
  chmodSync(readOnly, 0o555)
  assert.equal(oak.work("run", at("ran"), "--", "node", "-e", "0").status, 0)
  publish({ ran: done })

  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  const say = () => serve.text
  const kept = [["unpushed", /commits or stashed changes that are on no remote: 1$/u], ["uncommitted", /uncommitted changes/u], ["stashed", /commits or stashed changes that are on no remote/u], ["used", /a process still works in it|EPERM|EBUSY|EACCES/u], ["elsewhere", /a worktree at/u], ["inner", /are on no remote/u], ["broken", /can't be read by Git/u], ["bare", /uncommitted changes/u], ["rebasing", /a rebase or merge that stopped/u], ["tagged", /are on no remote: 1$/u]]
  // On Windows the stand-in gh can't be started, so nobody can tell what became of these.
  const gone = [at("clean"), at("behind"), at("borrowed"), at("ran"), at("old"), "home/shed/older", ...(process.platform === "win32" ? [] : ["o/r#1", "o/r#2"])]
  await until(() => gone.every((id) => serve.text.includes(`removed the folder of ${id},`)) && kept.every(([name]) => serve.text.includes(`kept the folder of ${at(name)},`)), { say, ms: 90_000 })
  for (const [name, why] of kept) assert.match(serve.text.split("\n").find((line) => line.includes(`${at(name)},`)), why)
  await until(() => gone.every((id) => !has(id)) && !readdirSync(workHome(oak.env)).some((name) => name.startsWith("gone-")), { say, ms: 90_000 })
  assert.ok(!existsSync(noteFile(oak.env, at("clean"))))
  assert.equal(statSync(shared).mode & 0o222, 0)

  // What held them has gone, so the next pass takes them, and says nothing again of the others.
  git(unpushed, "push", "-q", "origin", "topic")
  agent.kill("SIGKILL")
  await once(agent, "exit")
  await until(() => { appendFileSync(watched, "x"); return !has(at("unpushed")) && !has(at("used")) }, { say, ms: 90_000 })
  for (const [name] of kept) assert.equal(count(serve.text, `kept the folder of ${at(name)},`), 1, serve.text)
  for (const id of [at("uncommitted"), at("stashed"), at("elsewhere"), at("inner"), at("unreachable"), at("broken"), at("bare"), at("rebasing"), at("tagged"), at("waits"), at("paused"), at("unknown"), "other/garden/clean", "o/r#3", "o/r#4"]) assert.ok(has(id), id)
  assert.doesNotMatch(serve.text, /garden\/(?:waits|paused|unknown|unreachable),|r#3,/u)
})

test("commits whose branch is gone are safe in a pull request that has them in its history", { skip: process.platform === "win32" && "the stand-in gh can't be started" }, async (t) => {
  const { dir, host, publish, github } = world()
  const done = card("x", { status: "done" })
  publish({ moved: done, replaced: done, nowhere: done, mapped: done })
  const oak = host("oak")
  const { project, first, commit, make, has } = machine({ env: oak.env, dir })
  const pullsOf = {}
  /** A commit on a new branch of `at`, and the newest commit of pull request `number`, which this machine doesn't have. */
  const work = (at, number, { kept = true } = {}) => {
    git(at, "switch", "-q", "-c", `topic-${number}`, "origin/main")
    commit(at, `work ${number}`)
    const sha = git(at, "rev-parse", "HEAD")
    pullsOf[`repos/o/project/commits/${sha}/pulls`] = [number]
    git(first, "fetch", "-q", at, "HEAD")
    git(first, "switch", "-q", "--detach", kept ? "FETCH_HEAD" : "main")
    commit(first, `later ${number}`)
    git(first, "push", "-q", "origin", `HEAD:refs/pull/${number}/head`)
  }
  const clone = (name) => {
    const at = make(`home/garden/${name}`)
    git(at, "config", `url.${project}.insteadOf`, "https://github.com/o/project.git")
    git(at, "remote", "set-url", "origin", "https://github.com/o/project.git")
    return at
  }
  const moved = clone("moved")
  work(moved, 11)
  work(moved, 12)
  // Somebody pushed over its commit, so GitHub may drop it, whatever it still says.
  work(clone("replaced"), 13, { kept: false })
  commit(clone("nowhere"), "only here")
  // Here a fetch of a pull request would put its commit on a local branch, over what is only there. Of two commits in the same second Git names the first branch's, so this name comes after topic.
  const mapped = clone("mapped")
  git(mapped, "config", "--add", "remote.origin.fetch", "+refs/pull/*/head:refs/heads/upstream/*")
  git(mapped, "switch", "-q", "-c", "upstream/14")
  commit(mapped, "only on upstream/14")
  work(mapped, 14)
  github({ pullsOf })

  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => ["moved", "replaced", "nowhere", "mapped"].every((name) => serve.text.includes(`the folder of home/garden/${name},`)), { say: () => serve.text, ms: 90_000 })
  assert.match(serve.text, /removed the folder of home\/garden\/moved,/u)
  for (const name of ["replaced", "nowhere", "mapped"]) {
    assert.match(serve.text, new RegExp(`kept the folder of home/garden/${name},.* on no remote: 1`, "u"))
    assert.ok(has(`home/garden/${name}`))
  }
})

test("a folder stays while nobody can tell who works in it, and what can't be removed yet goes later", { skip: process.platform === "win32" && "Windows asks neither lsof nor find" }, async (t) => {
  const { dir, bin, host, publish } = world()
  publish({ plan: card("plan", { status: "done" }) })
  const watched = path.join(dir, "watched")
  writeFileSync(watched, "")
  const oak = host("oak", { watch: [watched] })
  const { make, has } = machine({ env: oak.env, dir })
  const readOnly = path.join(make("home/garden/plan"), "..", "modules")
  mkdirSync(readOnly)
  writeFileSync(path.join(readOnly, "file"), "x")
  chmodSync(readOnly, 0o555)
  make("o/r#1")
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  for (const name of ["lsof", "find"]) writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 })

  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  const says = (what) => until(() => { appendFileSync(watched, "x"); return serve.text.includes(what) }, { say: () => serve.text, ms: 90_000 })
  await says("lsof couldn't say whether a process works in it")
  assert.ok(has("home/garden/plan"))
  rmSync(path.join(bin, "lsof"))
  await says("couldn't remove all of")
  rmSync(path.join(bin, "find"))
  await until(() => { appendFileSync(watched, "x"); return !readdirSync(workHome(oak.env)).some((name) => name.startsWith("gone-")) }, { say: () => serve.text, ms: 90_000 })
  // GitHub didn't answer, so nobody can say that this one is finished, and the log doesn't either.
  assert.ok(has("o/r#1"))
  assert.doesNotMatch(serve.text, /of o\/r#1/u)
  assert.equal(count(serve.text, "kept the folder"), 1, serve.text)
})
