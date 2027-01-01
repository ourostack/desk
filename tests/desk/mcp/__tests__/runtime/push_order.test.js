// Push workers take turns across servers, sessions and Desk versions (#4186).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { bare, commit, git, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { handoffTarget, inBackground, leaveToTurn, pushInTurn, syncStatusPath } from "../../../../../plugins/desk/mcp/src/runtime/push-order.js"

const posix = { skip: process.platform === "win32" }
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (found, ms, what) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(100)) if (found()) return
  assert.fail(`${what} did not happen within ${ms / 1000} seconds`)
}

// This desk's push workers, from the process list: `waits` for the ones in a shell and `pushes` for the ones that are Node. A sync-push.js started without its
// turn has no --branch. It ends as soon as it has started a shell, so one that is still there after 8 seconds is pushing.
function workers(root) {
  const listed = spawnSync("ps", ["-axww", "-o", "pid=", "-o", "pgid=", "-o", "etime=", "-o", "command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C.UTF-8" } }).stdout
  const all = listed.split("\n").filter((line) => line.includes(`/sync-push.js --root ${root} `)).map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/u.exec(line))
    .map(([, pid, group, age, command]) => ({ pid: Number(pid), group: Number(group), old: !/^00:0[0-7]$/u.test(age), command }))
    .filter(({ pid, group }) => pid === group)
  return {
    looks: all.filter(({ command }) => command.startsWith("/bin/sh -c : desk-push-look;")),
    waits: all.filter(({ command }) => command.startsWith("/bin/sh -c PATH=")),
    pushes: all.filter(({ command, old }) => !command.startsWith("/bin/sh ") && (old || command.includes(" --branch "))),
  }
}
const none = ({ looks, waits, pushes }) => looks.length + waits.length + pushes.length === 0

// A stand-in for sync-push.js in a folder of its own, which notes when it starts and ends and works for `ms`.
async function standIn(name, ms) {
  const dir = await mkTempRoot(name)
  const log = path.join(dir, "log")
  const script = path.join(dir, "scripts", "sync-push.js")
  mkdirSync(path.dirname(script))
  writeFileSync(log, "")
  writeFileSync(script, `const { appendFileSync } = require("node:fs")\nconst note = (what) => appendFileSync(${JSON.stringify(log)}, what + " " + process.pid + "\\n")\nnote("start")\nsetTimeout(() => note("end"), ${ms})\n`)
  const root = path.join(dir, "désk of mine")
  const start = (options = {}) => {
    const [command, args] = pushInTurn({ root, env: process.env, branch: "main", debounceMs: 200, script, ...options })
    const child = spawn(command, args, { detached: true, stdio: "ignore" })
    return { pid: child.pid, ended: new Promise((resolve) => child.once("exit", resolve)) }
  }
  const lines = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
  return { root, script, start, lines }
}

test("saves from many servers at once become one push at work and one that waits, and every other one ends", posix, async () => {
  const { root, start, lines } = await standIn("desk-push-order-", 8000)
  const first = Array.from({ length: 8 }, () => start())
  await until(() => workers(root).waits.length > 0, 30_000, "a waiting worker")
  const later = Array.from({ length: 4 }, () => start())
  await Promise.all([...first, ...later].map(({ ended }) => ended))
  const seen = lines()
  // On a slow machine a save can come after the waiting worker has started, which needs one more turn. They never overlap.
  assert.ok(seen.length >= 4 && seen.length <= 8, `${seen.length / 2} workers pushed for 12 saves`)
  for (let i = 0; i < seen.length; i += 2) assert.equal(seen[i + 1], seen[i].replace("start", "end"), seen.join(", "))
})

test("a worker waits for one that an older Desk version started, and leaves its save to one that still waits", posix, async () => {
  const { root, script, start, lines } = await standIn("desk-push-order-old-", 6000)
  const older = spawn(process.execPath, [script, "--root", root, "--debounce-ms", "2000"], { detached: true, stdio: "ignore" })
  await until(() => lines().length === 1, 30_000, "the older worker's start")
  const waiting = start()
  await until(() => workers(root).waits.length === 1, 30_000, "the wait")
  // The shell that 3.2.1612 waits in, with the arguments it has there.
  const oldShell = 'PATH="$PATH:/usr/bin:/bin"; sleep "$1"; shift 9; exec "$@"'
  const old = spawn("/bin/sh", ["-c", oldShell, "desk-push", "20", "0", "30", "3600", "status", "meminfo", "1", "0", "cgroup", process.execPath, script, "--root", root, "--branch", "other", "--debounce-ms", "0"], { detached: true, stdio: "ignore" })
  const left = start({ branch: "other" })
  assert.equal(await left.ended, 0)
  assert.equal(lines().filter((line) => line.endsWith(` ${left.pid}`)).length, 0, "it pushed nothing itself")
  process.kill(-old.pid, "SIGKILL")
  await waiting.ended
  assert.deepEqual(lines(), [`start ${older.pid}`, `end ${older.pid}`, `start ${waiting.pid}`, `end ${waiting.pid}`])
})

// On a busy Linux machine `ps` can stop early and still report success (#4347).
for (const [what, cut] of [["empty", ":"], ["cut short", 'sed "/sync-push.js/,\\$d"']]) {
  test(`a worker looks again when the process list is ${what}, and waits for the push it then finds`, posix, async () => {
    const { root, script, start, lines } = await standIn("desk-push-order-short-", 6000)
    const pushing = start()
    await until(() => lines().length === 1, 30_000, "the first push")
    const bin = path.join(path.dirname(script), "bin")
    mkdirSync(bin)
    writeFileSync(path.join(bin, "ps"), `#!/bin/sh\nPATH=/usr/bin:/bin\nif mkdir "$0.used" 2>/dev/null; then ps "$@" | ${cut}; else exec ps "$@"; fi\n`, { mode: 0o755 })
    const [command, args] = pushInTurn({ root, env: process.env, branch: "main", debounceMs: 0, script })
    const next = spawn(command, args, { detached: true, stdio: "ignore", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
    await Promise.all([pushing.ended, new Promise((resolve) => next.once("exit", resolve))])
    assert.deepEqual(lines(), [`start ${pushing.pid}`, `end ${pushing.pid}`, `start ${next.pid}`, `end ${next.pid}`])
  })
}

// Replay Linux ps snapshots at the two exec boundaries, without depending on how long either command is missing.
// The last row of a whole snapshot belongs to the looking shell's own group. Print the PIDs it would wait for instead of starting Git.
async function decision(...snapshots) {
  const bin = await mkTempRoot("desk-push-order-exec-")
  const [command, args] = pushInTurn({ root: "/desk", env: process.env, branch: "main", debounceMs: 0, script: "/mcp/scripts/sync-push.js" })
  const rows = snapshots.map((lines, i) => `${i + 1}) ${lines.map((line) => `echo "$me ${line}"`).join("; ") || ":"};;`)
  writeFileSync(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  writeFileSync(path.join(bin, "ps"), `#!/bin/sh
me=$(id -u)
echo look >> "$0.looks"
case $(wc -l < "$0.looks" | tr -d ' ') in
${rows.join("\n")}
esac
`, { mode: 0o755 })
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }
  args[5] = 'echo "wait $2"'
  const ran = spawnSync(command, ["-c", 'export LOOKER=$$; exec "$@"', "test", command, ...args], { encoding: "utf8", env, timeout: 15_000 })
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(readFileSync(path.join(bin, "ps.looks"), "utf8").trim().split("\n").length, snapshots.length)
  return ran.stdout.trim()
}

const tail = "/mcp/scripts/sync-push.js --root /desk --branch main --debounce-ms 0"
const whole = `$((LOOKER+1)) $LOOKER S /bin/sh -c : desk-push-look; ... ${tail}`
const pushing = `41 41 Ss node ${tail}`
const waiting = `42 42 Ss /bin/sh -c PATH=... ${tail}`

test("a complete list with just [sh] during exec doesn't give two workers the same turn", posix, async () => {
  const changing = [pushing, "42 42 Rs [sh]", whole]
  assert.equal(await decision(changing, [pushing, waiting, whole]), "", "leave the save to the waiter")
  assert.equal(await decision(changing, [`42 42 Ss node ${tail}`, whole]), "wait 0 42", "the waiter is already pushing")
  const stalled = `1 1 Ts /bin/sh -c : desk-push-look; ... ${tail}`
  assert.equal(await decision(...Array(30).fill([stalled, pushing, whole]), [stalled, ...changing], [stalled, pushing, waiting, whole]), "")
  assert.equal(await decision([stalled, pushing, whole], ...Array(6).fill([])), "wait 0 41")
  const stopped = `41 41 Ts /bin/sh -c PATH=... ${tail}`
  assert.equal(await decision([stalled, stopped, whole], ...Array(6).fill([pushing])), "wait 0 41", "the suspended worker resumed")
})

test("a worker looks again while the shell becomes Node, even under another executable name", posix, async () => {
  for (const name of ["node", "desk-node", "node-22"]) {
    assert.equal(await decision([`41 41 Rs [${name}]`, whole], [`41 41 Ss ${name} ${tail}`, whole]), "wait 0 41")
  }
})

test("a cutoff doesn't erase a known push, but a complete list can show that it ended", posix, async () => {
  assert.equal(await decision(...Array(5).fill([pushing, "42 42 Rs [node]", whole]), []), "wait 0 41")
  assert.equal(await decision([pushing], ["41 41 Zs [node] <defunct>", whole]), "wait 0")
  assert.equal(await decision([pushing, `43 43 Ss node ${tail}`], ...Array(5).fill(["41 41 Zs [node] <defunct>"])), "wait 0 43")
  assert.equal(await decision(...Array(6).fill([])), "wait 0")
})

test("a save isn't left to a waiting worker that is suspended", posix, async () => {
  const { root, start, lines } = await standIn("desk-push-order-stop-", 5000)
  const pushing = start()
  await until(() => lines().length === 1, 30_000, "the first push")
  const stopped = start()
  await until(() => workers(root).waits.length === 1, 30_000, "the wait")
  process.kill(stopped.pid, "SIGSTOP")
  try {
    // The same server's next save names the suspended one as the worker before it.
    const saved = start({ before: stopped.pid })
    await Promise.all([pushing.ended, saved.ended])
    assert.ok(lines().includes(`end ${saved.pid}`), "it pushed the save itself")
  } finally {
    process.kill(stopped.pid, "SIGCONT")
  }
  await stopped.ended
})

test("a worker counts the one before it once, though its server names it and the process list shows it", posix, async () => {
  const { root, script, lines } = await standIn("desk-push-order-once-", 20_000)
  const pusher = spawn(process.execPath, [script, "--root", root, "--branch", "main", "--debounce-ms", "0"], { detached: true, stdio: "ignore" })
  await until(() => lines().length === 1, 30_000, "the push")
  const [command, args] = pushInTurn({ root, env: process.env, branch: "main", debounceMs: 0, before: pusher.pid, script })
  // A stand-in for the wait that prints what it would wait for.
  const waited = spawnSync(command, args.map((arg, i) => i === 5 ? 'echo "$2"' : arg), { encoding: "utf8" })
  pusher.kill("SIGKILL")
  assert.equal(waited.stdout.trim(), String(pusher.pid))
})

test("a worker goes past one that waits for a pull request's checks, but not past two", posix, async () => {
  const { root, script, start, lines } = await standIn("desk-push-order-checks-", 100)
  const env = { ...process.env, XDG_STATE_HOME: path.dirname(script) }
  mkdirSync(path.dirname(syncStatusPath({ root, env })), { recursive: true })
  writeFileSync(syncStatusPath({ root, env }), JSON.stringify({ publication: { pending_checks: true } }))
  const pusher = () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" })
  const checks = [pusher(), pusher()]
  try {
    const [command, args] = pushInTurn({ root, env, branch: "main", debounceMs: 0, script })
    // Two seconds of patience instead of thirty.
    const wait = (pids) => spawn(command, ["-c", args[5], "desk-push", "0", pids, "2", ...args.slice(9)], { detached: true, stdio: "ignore", env })
    const past = wait(String(checks[0].pid))
    await new Promise((resolve) => past.once("exit", resolve))
    assert.deepEqual(lines(), [`start ${past.pid}`, `end ${past.pid}`])
    const third = wait(checks.map(({ pid }) => pid).join(" "))
    await pause(6000)
    assert.equal(lines().length, 2, "it still waits")
    checks[0].kill("SIGKILL")
    await new Promise((resolve) => third.once("exit", resolve))
    assert.equal(lines().length, 4)
  } finally {
    for (const one of checks) one.kill("SIGKILL")
  }
})

test("a worker isn't left waiting by a process that only quotes the command, nor by one for another desk", posix, async () => {
  const { root, script, start, lines } = await standIn("desk-push-order-quote-", 100)
  const quotes = ["--", "--prompt", `run ${process.execPath} ${script} --root ${root}`]
  const agent = path.join(path.dirname(script), "agent.js")
  writeFileSync(agent, "setTimeout(() => {}, 60000)\n")
  const others = [[agent, "exec", quotes[2]], ["-e", "setTimeout(() => {}, 60000)", ...quotes], ["-e", "setTimeout(() => {}, 60000)", `${script} --root ${root}-2 --branch main --debounce-ms 0`]]
    .map((args) => spawn(process.execPath, args, { detached: true, stdio: "ignore" }))
  try {
    const { pid, ended } = start()
    await ended
    assert.deepEqual(lines(), [`start ${pid}`, `end ${pid}`])
    assert.deepEqual(others.map(({ exitCode }) => exitCode), [null, null, null])
  } finally {
    for (const other of others) other.kill("SIGKILL")
  }
})

test("sync-push.js leaves its push to a turn only when it was started in the background and hasn't had one", async () => {
  const { desk } = await mkShared()
  const started = []
  const spawnImpl = (command, args, options) => { started.push([command, args, options]); return Object.assign(new EventEmitter(), { pid: 1000, unref() {} }) }
  const leave = (argv, options = {}) => leaveToTurn({ argv, env: {}, script: "/desk/scripts/sync-push.js", background: () => true, platform: "linux", spawnImpl, ...options })
  assert.equal(leave(["--root", desk, "--debounce-ms", "2000"]), true)
  assert.equal(leave(["--root", desk, "--debounce-ms", "0"]), true, "a session's sync and a worker that hands off start it like this")
  assert.equal(started[0][0], "/bin/sh")
  assert.equal(started[0][1][6], "2")
  assert.deepEqual(started[0][1].slice(-7), ["/desk/scripts/sync-push.js", "--root", desk, "--branch", "main", "--debounce-ms", "0"])
  for (const [argv, options] of [
    [["--root", desk, "--branch", "main", "--debounce-ms", "0"]],
    [["--root", desk]],
    [["--root", desk, "--recover-crew", "0"]],
    [["--root", desk, "--debounce-ms", "2000"], { background: () => false }],
    [["--root", desk, "--debounce-ms", "2000"], { platform: "win32" }],
    [["--root", desk, "--debounce-ms", "2000"], { env: { GIT_DIR: "/elsewhere" } }],
    [["--root", desk, "--debounce-ms", "2000"], { env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.elsewhere.insteadOf", GIT_CONFIG_VALUE_0: "x" } }],
    [["--root", desk, "--debounce-ms", "2000"], { env: { GIT_CONFIG_COUNT: "many" } }],
    [["--root", desk, "--debounce-ms", "0"], { env: { DESK_SYNC_HANDOFF_TARGET: "another upstream" } }],
    [["--root", path.join(desk, "missing"), "--debounce-ms", "2000"]],
  ]) assert.equal(leave(argv, options), false, JSON.stringify([argv, options]))
  assert.equal(started.length, 2)
  // What hosts set for every server they start, and what a worker that hands off sets: the same refs as this checkout's.
  const refs = handoffTarget({ branch: "main", remote: "origin", merge: "refs/heads/main", tracking: "refs/remotes/origin/main" })
  assert.equal(leave(["--root", desk, "--debounce-ms", "0"], { env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.bareRepository", GIT_CONFIG_VALUE_0: "explicit", DESK_SYNC_HANDOFF_TARGET: refs } }), true)
  assert.equal(started[2][2].env.DESK_SYNC_HANDOFF_TARGET, undefined, "it was checked before the wait")
  assert.equal(leave(["--root", desk, "--debounce-ms", "0"], { spawnImpl: () => { throw new Error("EAGAIN") } }), false, "it pushes itself when no shell starts")
  assert.equal(inBackground({ devNull: path.join(desk, "missing") }), false, "without a null device to compare with, somebody may be reading")
  const failed = Object.assign(new EventEmitter(), { unref() {} })
  assert.equal(leave(["--root", desk, "--debounce-ms", "0"], { spawnImpl: () => failed }), false)
  assert.doesNotThrow(() => failed.emit("error", new Error("EAGAIN")), "the reason comes later, and must not end the push it now makes itself")
})

test("a sync-push.js that leads its own group with nobody reading it is in the background, and one an agent waits for isn't", posix, async () => {
  const dir = await mkTempRoot("desk-push-order-background-")
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/push-order.js", import.meta.url).href
  const answer = async (name, options) => {
    const file = path.join(dir, name)
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import { writeFileSync } from "node:fs"; import { inBackground } from ${JSON.stringify(module)}; writeFileSync(${JSON.stringify(file)}, String(inBackground()))`], options)
    await new Promise((resolve) => child.once("exit", resolve))
    return readFileSync(file, "utf8")
  }
  assert.equal(await answer("worker", { detached: true, stdio: "ignore" }), "true")
  assert.equal(await answer("silenced", { stdio: "ignore" }), "false")
  assert.equal(await answer("read", { detached: true, stdio: ["ignore", "pipe", "ignore"] }), "false")
})

test("a sync-push.js whose answer somebody reads pushes before it ends", posix, async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "read by hand")
  const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/sync-push.js", import.meta.url))
  const ran = spawnSync(process.execPath, [script, "--root", desk, "--debounce-ms", "0"], { encoding: "utf8" })
  assert.equal(ran.status, 0, ran.stderr)
  assert.match(ran.stdout, /delivered 1 local commit/u)
  assert.equal(subjectsOnOrigin(origin)[0], "read by hand")
})

// The reporter's own check, on real repositories.
test("30 saves from separate processes all reach a remote that keeps moving, with few workers, a slow Git and a worker killed partway", { ...posix, timeout: 420_000 }, async (t) => {
  const { origin, desk, elsewhere } = await mkShared()
  const slow = await mkTempRoot("desk-push-order-git-")
  const real = spawnSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  writeFileSync(path.join(slow, "git"), `#!/bin/sh\nsleep 0.05\nexec '${real}' "$@"\n`, { mode: 0o755 })
  const env = { ...process.env, PATH: `${slow}:${process.env.PATH}`, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.bareRepository", GIT_CONFIG_VALUE_0: "explicit" }
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/sync-worker.js", import.meta.url).href
  const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/sync-push.js", import.meta.url))
  const most = { waits: 0, pushes: 0 }
  let killed = null
  let moves = 0
  const move = async () => {
    await commit(elsewhere, `elsewhere/${moves}.md`, `${moves}\n`, `elsewhere ${moves}`)
    if (spawnSync("git", ["-C", elsewhere, "push", "-q", "origin", "main"]).status !== 0) {
      git(elsewhere, ["fetch", "-q", "origin"])
      git(elsewhere, ["rebase", "-q", "origin/main"])
    }
    moves += 1
  }
  const look = () => {
    const now = workers(desk)
    for (const kind of ["waits", "pushes"]) most[kind] = Math.max(most[kind], now[kind].length)
    // Only once another waits: by then this one is partway.
    if (killed === null && now.pushes.length > 0 && now.waits.length > 0) process.kill(killed = now.pushes[0].pid, "SIGKILL")
    return now
  }
  const servers = []
  for (let i = 0; i < 30; i += 1) {
    await commit(desk, `tasks/save-${i}.md`, `${i}\n`, `save ${i}`)
    // Every third save comes from a server of an older version, which starts the newest worker straight away, and each tenth from a session's sync.
    servers.push(i % 3 === 0
      ? spawn(process.execPath, [script, "--root", desk, "--debounce-ms", i % 10 === 0 ? "0" : "2000"], { detached: true, stdio: "ignore", env })
      : spawn(process.execPath, ["--input-type=module", "-e", `import { schedulePush } from ${JSON.stringify(module)}; schedulePush({ root: ${JSON.stringify(desk)} })`], { stdio: "ignore", env }))
    if (i % 2 === 0) await move()
    look()
    await pause(150)
  }
  const landed = () => new Set(subjectsOnOrigin(origin).filter((subject) => subject.startsWith("save ")))
  const end = Date.now() + 300_000
  for (let i = 0; Date.now() < end && !(landed().size === 30 && none(look())); i += 1) {
    if (i < 40) await move()
    await pause(250)
  }
  t.diagnostic(`at most ${most.pushes} pushing and ${most.waits} waiting; the remote moved ${moves} times; ${killed === null ? "none" : "one"} was killed`)
  assert.equal(landed().size, 30)
  assert.deepEqual(subjectsOnOrigin(origin).filter((subject) => subject.startsWith("save ")).sort(), Array.from({ length: 30 }, (_, i) => `save ${i}`).sort())
  assert.notEqual(killed, null, "one was killed while it pushed")
  assert.ok(none(workers(desk)), "no worker is left")
  assert.ok(most.pushes <= 3, `${most.pushes} workers pushed at once`)
  assert.ok(most.waits <= 3, `${most.waits} workers waited at once`)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1, "the killed worker's own checkout is cleared")
  assert.equal(bare(origin, ["ls-tree", "--name-only", "-r", "main", "tasks/"]).split("\n").filter((name) => name.startsWith("tasks/save-")).length, 30)
  assert.equal(servers.length, 30)
})
