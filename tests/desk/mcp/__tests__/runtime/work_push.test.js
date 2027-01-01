import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { startSeat } from "../../../../../plugins/desk/mcp/src/runtime/seats.js"
import { overtakePushes, watchPushes } from "../../../../../plugins/desk/mcp/src/runtime/work-push.js"
import { openDesk } from "../../../../../plugins/desk/mcp/src/runtime/work-ready.js"
import { removeTreeSync } from "../_remove_tree.js"
import { card, read, until, world } from "./_work_helpers.js"

const skip = process.platform === "win32" && "the stand-in gh is a script with a shebang, and Windows can't pause a process"
const ID = "home/garden/shed"
const HAND = "Hand this branch to its next worker"

/** A desk with one open card, and a repository `app` with the branches main, old and gone. */
function shed() {
  const it = world()
  it.publish({ shed: card("shed", { steps: [["build", "pending", "—"]] }) })
  const app = path.join(it.dir, "app.git")
  const git = (...args) => execFileSync("git", ["-C", app, ...args], { encoding: "utf8" }).trim()
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", app])
  const first = git("-c", "user.name=A", "-c", "user.email=a@localhost", "commit-tree", "4b825dc642cb6eb9a060e54bf8d69288fbee4904", "-m", "first")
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
  assert.match(read(path.join(dir, "said-again")), /another worker has home\/garden\/shed now/u)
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
  assert.match(read(path.join(dir, "said")), /another worker has/u)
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
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: home, TMPDIR: home, TEMP: home, TMP: home, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Robin", GIT_CONFIG_KEY_1: "safe.bareRepository", GIT_CONFIG_VALUE_1: "explicit" }
  const desks = [{ name: "home", repo: desk, branch: "main" }]
  const { git } = openDesk(desks[0], env)
  const take = (worker) => startSeat({ seat: ID, session: worker, host: worker, deskBranch: "", pid: process.pid, git, env, staleMs: 60_000 })
  const seat = take("my oak")
  assert.ok(seat.record)
  const agent = watchPushes({ seat: ID, worker: "my oak", desks, git, env })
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
  execFileSync("git", ["-C", empty, "update-ref", "-d", "refs/heads/first"])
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
  assert.equal(execFileSync("git", ["-C", empty, "log", "--format=%s", "first"], { encoding: "utf8" }).trim(), HAND)
  assert.deepEqual(notes(), [])
  // The seat changes hands right after the branch was noted.
  elm.leave()
  assert.ok(take("my oak").record)
  const hook = path.join(desk, "hooks", "post-receive")
  writeFileSync(hook, `#!/bin/sh\ngrep -q refs/pushes/ && git for-each-ref --format='delete %(refname)' refs/seats/ | git update-ref --stdin\nexit 0\n`)
  chmodSync(hook, 0o755)
  const between = inClone("push", "--force", "origin", "HEAD:refs/heads/new")
  assert.equal(between.status, 1)
  assert.match(between.stderr, /another worker has home\/garden\/shed now/u)
  assert.equal(notes().length, 1, "noted before the second look")
  assert.deepEqual(tops("new"), [HAND, "more work", "first"])
})
