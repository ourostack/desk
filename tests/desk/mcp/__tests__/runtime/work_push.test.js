import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { startSeat } from "../../../../../plugins/desk/mcp/src/runtime/seats.js"
import { overtakePushes, watchPushes } from "../../../../../plugins/desk/mcp/src/runtime/work-push.js"
import { openDesk, workHome } from "../../../../../plugins/desk/mcp/src/runtime/work-ready.js"
import { removeTreeSync } from "../_remove_tree.js"
import { card, issue, read, until, world } from "./_work_helpers.js"

const skip = process.platform === "win32" && "the stand-in gh is a script with a shebang, and Windows can't pause a process"
const ID = "home/garden/shed"
const HAND = "Hand this branch to its next worker"

function addGitConfig(env, key, value) {
  const at = Number(env.GIT_CONFIG_COUNT ?? 0)
  env[`GIT_CONFIG_KEY_${at}`] = key
  env[`GIT_CONFIG_VALUE_${at}`] = value
  env.GIT_CONFIG_COUNT = String(at + 1)
}

/** A desk with one open card, and a repository `app` with the branches main, old and gone. */
function shed(name = "app.git") {
  const it = world()
  it.publish({ shed: card("shed", { steps: [["build", "pending", "—"]] }) })
  const app = path.join(it.dir, name)
  const made = (input, ...args) => execFileSync("git", ["--git-dir", app, ...args], { encoding: "utf8", input, env: { ...process.env, GIT_CONFIG: undefined } }).trim()
  const git = (...args) => made(undefined, ...args)
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", app])
  // As GitHub does, it can leave files out of a fetch, and it has one to leave out.
  git("config", "uploadpack.allowFilter", "true")
  const tree = made(`100644 blob ${made("seeds", "hash-object", "-w", "--stdin")}\tseeds.txt\n`, "mktree")
  const first = git("-c", "user.name=A", "-c", "user.email=a@localhost", "commit-tree", tree, "-m", "first")
  for (const branch of ["main", "old", "gone"]) git("update-ref", `refs/heads/${branch}`, first)
  const script = (text) => {
    const file = path.join(it.dir, "agent.sh")
    writeFileSync(file, `set -u\ncd ${it.dir}\nexport GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@localhost GIT_COMMITTER_NAME=A GIT_COMMITTER_EMAIL=a@localhost\nmake() { git clone -q app.git $1; git -C $1 commit -q --allow-empty -m "$1"; }\n${text}`)
    return ["--", "sh", file]
  }
  const notes = () => it.git("for-each-ref", "--format=%(subject)", "refs/pushes/").split("\n").filter(Boolean)
  return { ...it, app, script, notes, tops: (branch) => git("log", "--format=%s", branch).split("\n"), branches: () => git("for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n"), remove: (branch) => git("update-ref", "-d", `refs/heads/${branch}`) }
}

test("once another machine has the card, no push of the worker before changes a branch, one that was on its way included", { skip }, async () => {
  const { dir, host, script, tops, branches, remove, notes } = shed()
  // Each push stands still in the repository's own hook, which runs after Desk's, until `go` is there.
  const first = host("oak").start("run", ID, ...script(`
late() {
  make $1
  printf '#!/bin/sh\\ntouch ${dir}/at-%s\\nwhile [ ! -e ${dir}/go ]; do sleep 0.1; done\\n' $1 > $1/.git/hooks/pre-push
  chmod +x $1/.git/hooks/pre-push
  git -C $1 push $2 origin HEAD:refs/heads/$3 > said-$1 2>&1; echo $? > code-$1
}
late plain --no-progress old & late forced --force old & late fresh --no-progress new & late freshforced --force new2 & late merged --no-progress gone &
wait
make again
cd again
git push --force origin HEAD:refs/heads/old > ../said-again 2>&1; echo $? > ../code-again
git fetch -q; git push --force-with-lease origin HEAD:refs/heads/new > ../said-lease 2>&1; echo $? > ../code-lease
sleep 60
`))
  const all = ["plain", "forced", "fresh", "freshforced", "merged"]
  await until(() => all.every((name) => read(path.join(dir, `said-${name}`)) !== "" || spawnSync("test", ["-e", path.join(dir, `at-${name}`)]).status === 0), { say: () => first.text })
  assert.equal(notes().length, 4, "one for each branch")
  // The machine sleeps, and its agent wakes up before its supervisor.
  first.child.kill("SIGSTOP")
  remove("gone")
  const elm = host("elm", { agent: ["node", "-e", "console.log(process.argv[1])", "{brief}"] })
  let next
  await until(() => (next = elm.work("run", ID)).status === 0, { say: () => next.stderr })
  assert.match(next.stdout, /\*\*Why you were opened:\*\*.*went silent/u)
  writeFileSync(path.join(dir, "go"), "")
  await until(() => read(path.join(dir, "code-lease")), { say: () => first.text })
  for (const name of [...all, "again", "lease"]) assert.equal(read(path.join(dir, `code-${name}`)), "1\n", `${name}: ${read(path.join(dir, `said-${name}`))}`)
  assert.match(read(path.join(dir, "said-again")), /nobody has home\/garden\/shed now/u)
  for (const branch of ["old", "new", "new2"]) assert.deepEqual(tops(branch), [HAND, "first"])
  assert.deepEqual(branches(), ["main", "new", "new2", "old"])
  assert.deepEqual(notes(), [])
  first.child.kill("SIGCONT")
  await first.ended
})

test("a worker's pushes go through and leave nothing behind, and those to a desk aren't noted", { skip }, () => {
  const { dir, host, script, tops, notes, desk } = shed()
  const oak = host("oak")
  const run = oak.work("run", ID, ...script(`
make work
git -C work push -q origin HEAD:refs/heads/new HEAD:refs/tags/v1 || exit 2
git --git-dir=${desk} for-each-ref --format='noted %(subject)' refs/pushes/
git -C ${dir}/seed push -q origin HEAD:refs/heads/side || exit 3
i=0; while [ "$(eval echo \\$GIT_CONFIG_KEY_$i)" != hook.desk-work.command ]; do i=$((i+1)); done
echo "HEAD 1 refs/heads/x 2" | sh -c "$(eval echo \\"\\$GIT_CONFIG_VALUE_$i\\") origin https://robin:secret@example.invalid/a/b.git" || exit 5
git --git-dir=${desk} for-each-ref --format='then %(subject)' refs/pushes/
`))
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(run.stdout.match(/^noted /gmu)?.length, 1)
  assert.equal(run.stdout.match(/^then /gmu)?.length, 2)
  assert.match(run.stdout, /https:\/\/example\.invalid\/a\/b\.git/u)
  assert.doesNotMatch(run.stdout, /secret/u)
  assert.deepEqual(tops("new"), ["work", "first"])
  assert.deepEqual(notes(), [])
  // So the next one starts without an empty commit.
  assert.equal(oak.work("run", ID, "--", "node", "-e", "0").status, 0)
  assert.deepEqual(tops("new"), ["work", "first"])
})

test("a takeover that can't reach a branch opens no agent and says which, and the next one goes on; main is left alone, and a refused push takes no note away", { skip }, async () => {
  const { dir, app, host, script, tops, notes } = shed()
  const first = host("oak").start("run", ID, ...script(`make work\ngit -C work push -q origin HEAD:refs/heads/new HEAD:refs/heads/main\ntouch pushed\nwhile [ ! -e try ]; do sleep 0.1; done\ngit -C work push --force origin HEAD:refs/heads/new > said 2>&1; echo $? > code; sleep 60`))
  await until(() => spawnSync("test", ["-e", path.join(dir, "pushed")]).status === 0, { say: () => first.text })
  first.child.kill("SIGSTOP")
  const closed = path.join(app, "hooks", "pre-receive")
  writeFileSync(closed, "#!/bin/sh\nexit 1\n")
  chmodSync(closed, 0o755)
  const elm = host("elm", { agent: ["node", "-e", "console.log('ran', process.argv[1])", "{brief}"] })
  let refused
  await until(() => (refused = elm.work("run", ID)).stderr.includes("app.git"), { say: () => refused.stderr })
  assert.equal(refused.status, 1)
  assert.doesNotMatch(refused.stdout, /ran/u)
  const left = notes()
  writeFileSync(path.join(dir, "try"), "")
  await until(() => read(path.join(dir, "code")), { say: () => first.text })
  assert.match(read(path.join(dir, "said")), /nobody has/u)
  assert.deepEqual(notes(), left)
  assert.ok(left.some((note) => note.includes('"branch":"new"')))
  rmSync(closed)
  const next = elm.work("run", ID)
  assert.equal(next.status, 0, next.stderr)
  assert.match(next.stdout, /\*\*Why you were opened:\*\*.*went silent/u)
  assert.deepEqual(tops("new"), [HAND, "work", "first"])
  assert.deepEqual(tops("main"), ["work", "first"])
  assert.deepEqual(notes(), [])
  first.child.kill("SIGCONT")
  await first.ended
})

test("a push is refused while the seat can't be read, and a Git that leaves the hook out opens no agent", { skip }, async () => {
  const { dir, bin, desk, host, script, branches } = shed()
  const oak = host("oak", { staleSeconds: 60 })
  const first = oak.start("run", ID, ...script(`make work\ntouch made\nwhile [ -e ${desk} ]; do sleep 0.1; done\ngit -C work push origin HEAD:refs/heads/new > said 2>&1; echo $? > code; sleep 60`))
  await until(() => spawnSync("test", ["-e", path.join(dir, "made")]).status === 0, { say: () => first.text })
  renameSync(desk, `${desk}.away`)
  await until(() => read(path.join(dir, "code")), { say: () => first.text })
  renameSync(`${desk}.away`, desk)
  assert.equal(read(path.join(dir, "code")), "1\n")
  assert.match(read(path.join(dir, "said")), /push again/u)
  assert.deepEqual(branches(), ["gone", "main", "old"])
  first.child.kill("SIGTERM")
  await first.ended
  await sleep(100)
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
  writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" hook run "*) exit 1;; esac\nexec ${real} "$@"\n`)
  chmodSync(path.join(bin, "git"), 0o755)
  const old = oak.work("run", ID, "--", "node", "-e", "console.log('ran')")
  assert.equal(old.status, 1)
  assert.match(old.stderr, /Git 2\.54/u)
  assert.doesNotMatch(old.stdout, /ran/u)
})

// Needs no stand-in and no paused process, so it also shows that the hook runs in the shell of Git for Windows.
test("on every system, Git runs the check before a push: a worker's own goes through, and a replaced worker's doesn't", () => {
  const { dir, app, desk, notes, tops } = shed()
  const home = path.join(dir, "it's home")
  mkdirSync(home)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: home, TMPDIR: home, TEMP: home, TMP: home }
  delete env.GIT_AUTHOR_NAME // The commit author must come from Git config, not the session.
  addGitConfig(env, "user.name", "Robin")
  addGitConfig(env, "author.name", "Robin")
  // Git reads inherited -c options after the numbered entries.
  if (env.GIT_CONFIG_PARAMETERS) env.GIT_CONFIG_PARAMETERS += " 'author.name'='Robin'"
  addGitConfig(env, "safe.bareRepository", "explicit")
  const desks = [{ name: "home", repo: desk, branch: "main" }]
  const { git } = openDesk(desks[0], env)
  const take = (worker) => startSeat({ seat: ID, session: worker, host: worker, deskBranch: "", pid: process.pid, git, env, staleMs: 60_000 })
  const seat = take("my oak")
  assert.ok(seat.record)
  const agent = watchPushes({ seat: ID, worker: "my oak", log: path.join(dir, "pushes.log"), desks, git, env })
  const clone = path.join(dir, "clone")
  const inClone = (...args) => spawnSync("git", ["-C", clone, "-c", "user.email=robin@localhost", ...args], { encoding: "utf8", env: agent })
  execFileSync("git", ["clone", "-q", app, clone])
  assert.equal(inClone("commit", "-q", "--allow-empty", "-m", "more work").status, 0)
  assert.equal(inClone("log", "-1", "--format=%an").stdout.trim(), "Robin", "the setting that was there is kept")
  assert.equal(inClone("push", "origin", "HEAD:refs/tags/v1").status, 0)
  const pushed = inClone("push", "origin", ":/more work:refs/heads/new")
  assert.equal(pushed.status, 0, pushed.stderr)
  const spare = path.join(dir, "spare.git")
  execFileSync("git", ["init", "-q", "--bare", spare])
  assert.equal(inClone("push", spare, "HEAD:refs/heads/new").status, 0)
  const empty = path.join(dir, "empty.git")
  execFileSync("git", ["init", "-q", "--bare", empty])
  assert.equal(inClone("push", empty, "HEAD:refs/heads/first").status, 0)
  execFileSync("git", ["--git-dir", empty, "update-ref", "-d", "refs/heads/first"])
  assert.equal(notes().length, 3)
  seat.leave()
  const elm = take("elm")
  assert.ok(elm.record)
  const online = (args, options) => args[1] === "--get-url" ? { stdout: "https://example.invalid/a/desk.git\n" } : git(args, options)
  const local = spawnSync("git", ["-C", clone, "push", spare, "HEAD:refs/heads/test"], { encoding: "utf8", env: watchPushes({ seat: ID, worker: "my oak", desks, git: online, env }) })
  assert.equal(local.status, 0, `a push to a folder isn't checked when the desk isn't in one: ${local.stderr}`)
  removeTreeSync(spare)
  const said = []
  const overtake = (check) => overtakePushes({ seat: ID, desks, git, env, say: (line) => said.push(line), check })
  assert.throws(() => overtake(() => { throw new Error("somebody else has the seat") }), /^Error: somebody else has the seat$/u)
  assert.deepEqual(tops("new"), ["more work", "first"])
  assert.ok(overtake(() => {}) > 0)
  assert.match(said[0], /spare\.git, because this machine has no such folder/u)
  const late = inClone("push", "--force", "origin", "HEAD:refs/heads/new")
  assert.equal(late.status, 1)
  assert.match(late.stderr, /another worker has home\/garden\/shed now/u)
  assert.deepEqual(tops("new"), [HAND, "more work", "first"])
  assert.equal(execFileSync("git", ["--git-dir", empty, "log", "--format=%s", "first"], { encoding: "utf8" }).trim(), HAND)
  assert.deepEqual(notes(), [])
  // The seat changes hands right after the branch was noted.
  elm.leave()
  assert.ok(take("my oak").record)
  const hook = path.join(desk, "hooks", "post-receive")
  writeFileSync(hook, `#!/bin/sh\ngrep -q refs/pushes/ && git for-each-ref --format='delete %(refname)' refs/seats/ | git update-ref --stdin\nexit 0\n`)
  chmodSync(hook, 0o755)
  const between = inClone("push", "--force", "origin", "HEAD:refs/heads/new")
  assert.equal(between.status, 1)
  assert.match(between.stderr, /nobody has home\/garden\/shed now/u)
  assert.equal(notes().length, 1, "noted before the second look")
  assert.deepEqual(tops("new"), [HAND, "more work", "first"])
})

// Nothing here is a stand-in for Git or needs a paused process, so it runs on Windows too, where a machine has no desk and this check is an agent's only guard.
test("on every system, an issue's claim guards its pushes: kept while nobody took it, refused after a takeover, and each refusal says why in a log", async () => {
  const ID = "robin/garden#7"
  const { dir, app, host, tops, branches, github } = shed("robin/garden.git")
  const slashes = (file) => file.replaceAll("\\", "/")
  const at = (name) => path.join(dir, name)
  const other = at("other.git")
  execFileSync("git", ["init", "-q", "--bare", other])
  const claim = (state) => writeFileSync(at("claim.json"), JSON.stringify({ ...JSON.parse(read(at("claim.json")) || "{}"), ...state }))
  claim({})
  writeFileSync(at("tool.mjs"), `
import { readFileSync, writeFileSync } from "node:fs"
const [what, , worker] = process.argv.slice(2), file = ${JSON.stringify(at("claim.json"))}, state = JSON.parse(readFileSync(file, "utf8"))
if (state.down) { console.error("no network"); process.exit(1) }
if (what === "claim") {
  if (state.holder && !state.lapsed) { console.error("held by " + state.holder); process.exit(1) }
  writeFileSync(file, JSON.stringify({ holder: worker }))
} else if (what === "release" && state.holder === worker) {
  writeFileSync(file, JSON.stringify({ holder: null }))
} else if (state.pull) {
  console.error("ouro-pr: the claim on #7 by " + state.holder + " since 2027-01-01T00:00:00Z lapsed (x).\\nouro-pr: could not read merge status.")
  process.exit(1)
} else console.log(state.holder ? (state.lapsed ? "lapsed " : "claimed ") + state.holder + " since 2027-01-01T00:00:00Z comment x" : "free released-by " + state.was + " at 2027-01-01T00:00:00Z\\nclaimed nobody since then")
`)
  // Does what the test writes in do-<name>, and several at a time.
  writeFileSync(at("agent.mjs"), `
import { spawn, execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
process.chdir(${JSON.stringify(dir)})
execFileSync("git", ["clone", "-q", "robin/garden.git", "clone"])
execFileSync("git", ["-C", "clone", "-c", "user.name=A", "-c", "user.email=a@localhost", "commit", "-q", "--allow-empty", "-m", "work"])
writeFileSync("ready", "")
while (!existsSync("end")) {
  for (const name of readdirSync(".").filter((name) => name.startsWith("do-"))) {
    const args = JSON.parse(readFileSync(name, "utf8"))
    renameSync(name, "did-" + name)
    let said = ""
    const child = spawn("git", ["-C", "clone", "push", ...args])
    child.stderr.on("data", (data) => { said += data })
    child.on("close", (code) => { writeFileSync("part-" + name, JSON.stringify({ code, said })); renameSync("part-" + name, name.replace("do-", "done-")) })
  }
  await new Promise((resolve) => setTimeout(resolve, 50))
}
`)
  const tool = (what) => [process.execPath, at("tool.mjs"), what, "{issue}", "{worker}"]
  const url = "https://github.com/robin/garden.git"
  execFileSync("git", ["--git-dir", app, "remote", "add", "fixture", url])
  const box = (name) => {
    const it = host(name, { desks: [], claim: tool("claim"), holder: tool("status"), release: tool("release") })
    Object.assign(it.env, { TEMP: it.home, TMP: it.home })
    addGitConfig(it.env, `url.${slashes(app)}.insteadOf`, url)
    addGitConfig(it.env, `url.${slashes(app)}.pushInsteadOf`, url)
    // An equally specific rewrite inherited from the session can win. Check before any transfer.
    for (const flags of [[], ["--push"]]) {
      const args = ["--git-dir", app, "remote", "get-url", "--all", ...flags, "fixture"]
      assert.ok(execFileSync("git", args, { env: it.env, encoding: "utf8" }).trim() === slashes(app), "the issue repository must be the local fixture")
    }
    return it
  }
  const oak = box("oak")
  const first = oak.start("run", ID, "--", process.execPath, at("agent.mjs"))
  const say = () => first.text
  await until(() => existsSync(at("ready")), { say })
  const push = (name, ...args) => {
    writeFileSync(at(`new-${name}`), JSON.stringify(args))
    renameSync(at(`new-${name}`), at(`do-${name}`))
    return until(() => existsSync(at(`done-${name}`)) && JSON.parse(read(at(`done-${name}`))), { ms: 60_000, say })
  }
  const notes = () => execFileSync("git", ["--git-dir", app, "for-each-ref", "--format=%(subject)", "refs/pushes/"], { encoding: "utf8" }).split("\n").filter(Boolean)
  const refusedFor = (result, why) => { assert.equal(result.code, 1, result.said); assert.match(result.said, why) }

  claim({ down: true })
  refusedFor(await push("down", "origin", "HEAD:refs/heads/new"), /GitHub couldn't be read/u)
  assert.deepEqual(branches(), ["gone", "main", "old"])
  claim({ down: false })
  const refs = path.join(workHome(oak.env), "refs")
  renameSync(refs, `${refs}-away`)
  writeFileSync(refs, "")
  refusedFor(await push("disk", "origin", "HEAD:refs/heads/new"), /is still yours: EEXIST/u)
  unlinkSync(refs)
  renameSync(`${refs}-away`, refs)
  claim({ lapsed: true })
  const again = await push("lapsed", "origin", "HEAD:refs/heads/new")
  assert.equal(again.code, 0, again.said)
  assert.deepEqual(notes(), ['{"branch":"new","fresh":true}'], "no folder, machine or repository in a public place")
  claim({ pull: true })
  const pull = await push("pull", "origin", "HEAD:refs/heads/new")
  assert.equal(pull.code, 0, `the claim was read, though how the pull request merges wasn't: ${pull.said}`)
  claim({ pull: false })
  assert.equal((await push("other", slashes(other), "HEAD:refs/heads/new")).code, 0)
  assert.equal(notes().length, 1, "another repository may be private, so its name stays out")

  // Two pushes stand still after Desk's check, until `go` is there.
  const hook = at("clone/.git/hooks/pre-push")
  mkdirSync(path.dirname(hook), { recursive: true })
  writeFileSync(hook, `#!/bin/sh\necho x >> '${slashes(at("at"))}'\nwhile [ ! -e '${slashes(at("go"))}' ]; do sleep 0.1; done\n`)
  chmodSync(hook, 0o755)
  const frozen = [push("frozen", "--no-progress", "origin", "HEAD:refs/heads/old"), push("frozenfresh", "--force", "origin", "HEAD:refs/heads/new2")]
  await until(() => read(at("at")).split("\n").length === 3, { ms: 60_000, say })
  // The stand-in gh needs a shebang. A takeover must hold back the old pushes even when there's no work for an agent.
  if (process.platform !== "win32") {
    github({ refs: { [ID]: issue(ID, { labels: ["waiting"], comments: ["Look again by: 2099-01-05"] }) } })
    const idle = box("ash").work("run", ID)
    assert.match(idle.stderr, /nothing to do now: it waits for 2099/u)
    assert.equal(JSON.parse(read(at("claim.json"))).holder, null)
    assert.deepEqual(notes(), [])
  }
  const next = box("elm").work("run", ID, "--", process.execPath, "-e", "console.log('ran')")
  assert.equal(next.status, 0, next.stderr)
  assert.match(next.stdout, /ran/u)
  const handed = () => {
    assert.deepEqual([tops("old"), tops("new"), tops("new2")], [[HAND, "first"], [HAND, "work", "first"], [HAND, "first"]])
    assert.deepEqual(branches(), ["gone", "main", "new", "new2", "old"])
    assert.deepEqual(notes(), [])
  }
  handed()
  writeFileSync(at("go"), "")
  for (const late of await Promise.all(frozen)) assert.notEqual(late.code, 0, late.said)
  const taken = /another worker has robin\/garden#7 now \(elm-/u
  refusedFor(await push("plain", "origin", "HEAD:refs/heads/old"), taken)
  refusedFor(await push("forced", "--force", "origin", "HEAD:refs/heads/new"), taken)
  refusedFor(await push("fresh", "origin", "HEAD:refs/heads/new3"), taken)
  claim({ was: JSON.parse(read(at("claim.json"))).holder, holder: null })
  refusedFor(await push("free", "--force", "origin", "HEAD:refs/heads/new"), /nobody has robin\/garden#7 now/u)
  handed()
  writeFileSync(at("end"), "")
  await first.ended
  const log = read(path.join(workHome(oak.env), "pushes.log")).trim().split("\n")
  assert.deepEqual(log.map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /u, "").match(/^(\S+): robin\/garden#7: .*(couldn't be read|EEXIST|another worker|nobody has)/u)?.slice(1)), [["new", "couldn't be read"], ["new", "EEXIST"], ["old", "another worker"], ["new", "another worker"], ["new3", "another worker"], ["new", "nobody has"]])
})
