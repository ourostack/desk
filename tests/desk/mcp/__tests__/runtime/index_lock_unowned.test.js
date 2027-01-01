import { test } from "node:test"
import { strict as assert } from "node:assert"
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { once } from "node:events"
import { spawn, spawnSync } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { mkTempRoot } from "../_temp_roots.js"
import { commit, git, mkShared } from "./_sync_delivery.js"
import { uncommittedPaths } from "../../../../../plugins/desk/mcp/src/desk/tidy.js"
import { hostLanes } from "../../../../../plugins/desk/mcp/src/runtime/lanes.js"
import { runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { track_create } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { hasUnstagedWork, unstagedFiles, withLocksNamed } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { lockIndex, unownedLockAdvice } from "../../../../../plugins/desk/mcp/src/util/index-lock.js"
import { changedNames, readOnlyEnv, unchanged } from "../../../../../plugins/desk/mcp/src/util/read-only-git.js"

// An index lock that names nobody (#4101): Desk's reads never leave one, and a save that meets one says what to do and leaves it alone.

// Set in some shells, this would hide a read that forgot to ask for it.
delete process.env.GIT_OPTIONAL_LOCKS

const lockOf = desk => path.join(desk, ".git", "index.lock")
const saveTo = (desk, name) => desk_save({ deskRoot: desk, input: { message: `save ${name}`, files: [{ path: name, content: `${name}\n` }] }, schedulePush: () => {} })
const finishSteps = (desk, route) => {
  const { tool, arguments: input } = route.steps[1]
  assert.equal(tool, "desk_save")
  return desk_save({ deskRoot: desk, input, schedulePush: () => {} })
}
const windows = process.platform === "win32"

async function fresh() {
  process.env.XDG_STATE_HOME = await mkTempRoot("desk-index-lock-state-")
  const { desk } = await mkShared()
  await commit(desk, "held.md", "held\n", "a file whose time will change")
  await commit(desk, "held.bin", "a\0b", "a binary file whose time will change")
  return desk
}
const newTime = (desk, ...names) => {
  for (const name of names.length ? names : ["held.md", "held.bin"]) utimesSync(path.join(desk, name), new Date(), new Date(Date.now() + 86_400_000))
}
const gone = async (check, tries = 100) => {
  for (let i = 0; i < tries; i++) {
    if (check()) return true
    await sleep(100)
  }
  return false
}

// A real Git stopped while it holds the index lock. `git status` waits on a pipe it reads as an ignore file; `git diff` waits in a content filter.
async function gitHoldingLock(desk, command) {
  const held = path.join(desk, ".git", "held")
  if (command === "status") {
    mkdirSync(path.join(desk, "new"))
    writeFileSync(path.join(desk, "new", "a.md"), "a\n")
    spawnSync("mkfifo", [path.join(desk, "new", ".gitignore")])
  } else {
    git(desk, ["config", "filter.hold.clean", "if test -e .git/index.lock; then : > .git/held; n=600; while test -e .git/held && test $n -gt 0; do sleep 0.1; n=$((n-1)); done; fi; cat"])
    mkdirSync(path.join(desk, ".git", "info"), { recursive: true })
    writeFileSync(path.join(desk, ".git", "info", "attributes"), "held.md filter=hold\n")
    newTime(desk)
  }
  const env = { ...process.env }
  delete env.GIT_OPTIONAL_LOCKS
  const child = spawn("git", ["-C", desk, command], { env, stdio: "ignore", windowsHide: true })
  const ended = once(child, "exit")
  const holds = await gone(() => existsSync(lockOf(desk)) && (command === "status" || existsSync(held)), command === "status" ? 30 : 100)
  const release = () => {
    // The save's own Git holds the lock too, and would wait in this filter.
    if (command === "diff") git(desk, ["config", "--unset", "filter.hold.clean"])
    if (command === "status") unlinkSync(path.join(desk, "new", ".gitignore"))
    else unlinkSync(held)
  }
  return {
    holds,
    finish: async () => { release(); await ended },
    kill: async () => {
      child.kill("SIGKILL")
      await ended
      release()
    },
  }
}

for (const command of ["status", "diff"]) test(`#4101: a save after a killed \`git ${command}\` says what holds the index and what to do, and its steps commit it`, { skip: windows && "a killed git.exe leaves its real Git running" }, async (t) => {
  const desk = await fresh()
  const running = await gitHoldingLock(desk, command)
  await running.kill()
  if (!running.holds && command === "status") return t.skip("this Git takes the lock only while it writes the index")
  const { ino, mtime, size } = lstatSync(lockOf(desk))
  assert.equal(size, 0)

  const refused = await saveTo(desk, "saved.md")
  assert.notEqual(refused.status, "committed")
  const { reason } = refused.commit
  assert.match(reason, /index\.lock', an empty file last changed \d+ seconds? ago, at /u)
  assert.ok(reason.includes(mtime.toISOString()), reason)
  assert.match(reason, /look again in a minute\. If it is still there, run lsof -a -c git -d cwd, .*move that file out of the \.git folder\./u)
  assert.equal(lstatSync(lockOf(desk)).ino, ino)
  assert.equal(readFileSync(path.join(desk, "saved.md"), "utf8"), "saved.md\n")

  unlinkSync(lockOf(desk))
  assert.equal((await finishSteps(desk, refused.commit.route_around)).status, "committed")
  assert.equal((await runPushWorker({ root: desk, clock: { sleep: async () => {} } })).result, "ok")
  assert.equal(git(desk, ["show", "origin/main:saved.md"]), "saved.md\n")
})

test("#4101 #4121: a running Git keeps its lock and the suggested retry saves the file after Git finishes", { skip: windows && "the content filter needs a POSIX shell" }, async () => {
  const desk = await fresh()
  const running = await gitHoldingLock(desk, "diff")
  let refused
  try {
    assert.equal(running.holds, true)
    const { ino } = lstatSync(lockOf(desk))
    refused = await saveTo(desk, "saved.md")
    assert.equal(refused.status, "commit_failed")
    assert.equal(lstatSync(lockOf(desk)).ino, ino)
  } finally {
    await running.finish()
  }
  assert.equal(existsSync(lockOf(desk)), false)
  assert.match(refused.next, /index\.lock.*save again/u)
  const saved = await finishSteps(desk, refused.commit.route_around)
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(git(desk, ["show", "HEAD:saved.md"]), "saved.md\n")
})

test("#4101: after the lock, the steps commit what each tool wrote, once, and keep an edit made since", async () => {
  const desk = await fresh()
  const quiet = { deskRoot: desk, schedulePush: () => {} }
  const lock = () => writeFileSync(lockOf(desk), "")
  const routeOf = answer => (answer.route_around ?? answer.commit.route_around)
  lock()
  const saved = await saveTo(desk, "saved.md")
  const track = await track_create({ ...quiet, input: { slug: "locked", title: "Locked", scope: "A made-up track." } })
  unlinkSync(lockOf(desk))
  assert.match(saved.next, /index\.lock.*save again.*commit\.route_around\.steps/u)
  assert.match(track.next ?? track.commit.next, /run (?:commit\.)?route_around\.steps now, in order/u)
  writeFileSync(path.join(desk, "saved.md"), "saved.md\nadded by another session\n")
  for (const answer of [saved, track]) assert.equal((await finishSteps(desk, routeOf(answer))).status, "committed")
  assert.match(git(desk, ["show", "HEAD:saved.md"]), /added by another session/u)

  await task_create({ ...quiet, input: { track: "locked", slug: "job", title: "Job", body: "Made up." } })
  lock()
  const updated = await task_update({ ...quiet, input: { track: "locked", slug: "job", body_append: "Only once." } })
  unlinkSync(lockOf(desk))
  assert.equal((await finishSteps(desk, routeOf(updated))).status, "committed")
  assert.equal(git(desk, ["show", "HEAD:locked/job/task.md"]).split("Only once.").length, 2)
  assert.equal(git(desk, ["status", "--porcelain", "--", "locked", "saved.md"]).trim(), "")
})

test("#4121: a running Desk keeps its lock and the retry saves the file without repeating the write", async () => {
  const desk = await fresh()
  assert.equal(lockIndex(path.join(desk, ".git", "index"), `moving this checkout to ${git(desk, ["rev-parse", "HEAD"]).trim()}`), "locked")
  const { ino } = lstatSync(lockOf(desk))
  const refused = await saveTo(desk, "saved.md")
  assert.equal(refused.status, "commit_failed")
  assert.equal(lstatSync(lockOf(desk)).ino, ino)
  assert.ok(refused.commit.reason.includes(`Desk process ${process.pid}`), refused.commit.reason)
  assert.match(refused.next, /index\.lock.*save again/u)
  assert.deepEqual(refused.commit.route_around.steps[1].arguments, { paths: ["saved.md"], message: "save saved.md" })
  unlinkSync(lockOf(desk))
  writeFileSync(path.join(desk, "saved.md"), "saved.md\nadded while waiting\n")
  assert.equal((await finishSteps(desk, refused.commit.route_around)).status, "committed")
  assert.equal(git(desk, ["show", "HEAD:saved.md"]), "saved.md\nadded while waiting\n")
})

test("#4121: a deletion also gets a usable retry when Git holds the lock", async () => {
  const desk = await fresh()
  unlinkSync(path.join(desk, "held.md"))
  writeFileSync(lockOf(desk), "")
  const refused = await desk_save({ deskRoot: desk, input: { message: "delete it", paths: ["held.md"] }, schedulePush: () => {} })
  unlinkSync(lockOf(desk))
  assert.match(refused.next, /index\.lock.*save again/u)
  const route = refused.commit.route_around
  for (const [command, ...args] of route.steps[0].argv) assert.equal(spawnSync(command, args).status, 0, args.join(" "))
  assert.equal((await finishSteps(desk, route)).status, "committed")
  assert.equal(git(desk, ["ls-tree", "--name-only", "HEAD", "held.md"]), "")
})

test("#4121: a save that may not write to .git isn't told to save again", { skip: windows || process.getuid() === 0 }, async () => {
  const desk = await fresh()
  const { mode } = lstatSync(path.join(desk, ".git"))
  chmodSync(path.join(desk, ".git"), 0o555)
  try {
    const refused = await saveTo(desk, "saved.md")
    assert.match(refused.commit.reason, /index\.lock': Permission denied/u)
    assert.doesNotMatch(refused.next, /save again/u)
    assert.ok(refused.commit.route_around.held)
  } finally {
    chmodSync(path.join(desk, ".git"), mode)
  }
})

test("#4101: the advice fits the lock and the system, and a lock that names a Desk gets none", async () => {
  const index = path.join(await mkTempRoot("desk-index-lock-"), "index")
  const lock = `${index}.lock`
  assert.equal(unownedLockAdvice(index), null)
  writeFileSync(lock, "DIRC")
  for (const [ago, words] of [[1000, "1 second"], [90_000, "1 minute"], [3 * 3_600_000, "3 hours"], [3 * 86_400_000, "3 days"], [-60_000, "0 seconds"]]) {
    utimesSync(lock, new Date(), new Date(Date.now() - ago - (ago > 0 ? 200 : 0)))
    assert.ok(unownedLockAdvice(index).includes(`a file of 4 bytes last changed ${words} ago`), unownedLockAdvice(index))
  }
  assert.match(unownedLockAdvice(index), /isn't empty, so it may belong to a commit that is waiting for a hook or an editor/u)
  assert.match(unownedLockAdvice(index, "win32"), /run powershell .*Get-Process git/u)
  assert.match(unownedLockAdvice(index, "linux"), /run lsof -a -c git -d cwd/u)
  writeFileSync(lock, `Desk process 123 is moving this checkout to ${"a".repeat(40)}. Its prepared index is index.desk-123.\n`)
  assert.equal(unownedLockAdvice(index), null)
})

// A Git that takes the index lock to save new file times also rewrites the index, whichever version it is.
for (const [name, read] of [
  ["the tidy check", desk => uncommittedPaths(desk, ".")],
  ["the check for unstaged work", desk => hasUnstagedWork(desk, ["held.md", "held.bin"], (...args) => spawnSync(...args))],
  ["a save's list of files", desk => unstagedFiles(desk, "", ["held.md", "held.bin"], (...args) => spawnSync(...args))],
  ["the lane check", async desk => (await hostLanes(process.env).git(desk, ["status", "--porcelain"])).stdout],
  ["sync's status", desk => runner(spawnSync, desk)(["status", "--porcelain"])],
  ["sync's comparison", desk => unchanged(args => runner(spawnSync, desk)(args)) ? "" : "changed"],
]) test(`#4101: ${name} doesn't take the index lock, and a new time alone is no change`, async () => {
  const desk = await fresh()
  newTime(desk)
  const index = () => readFileSync(path.join(desk, ".git", "index"))
  const before = index()
  const answer = await read(desk)
  assert.deepEqual(index(), before)
  assert.ok(answer === false || answer.length === 0 || (answer.status === 0 && answer.stdout === ""), JSON.stringify(answer))
})

for (const nul of [[], ["-z"]]) test(`#4101: changed files are named as \`git diff --name-only${nul.length ? " -z" : ""}\` names them`, async () => {
  const desk = await fresh()
  for (const name of ["text.md", "gone.md", "mode.sh", "image.bin", "time.md"]) await commit(desk, name, name.endsWith("bin") ? "a\0b" : `${name}\n`, name)
  writeFileSync(path.join(desk, "text.md"), "other\n")
  writeFileSync(path.join(desk, "image.bin"), "a\0c")
  unlinkSync(path.join(desk, "gone.md"))
  if (!windows) chmodSync(path.join(desk, "mode.sh"), 0o755)
  writeFileSync(path.join(desk, "added.md"), "gone.md\n")
  git(desk, ["add", "-N", "added.md"])
  newTime(desk, "time.md", "held.bin")
  const args = ["diff", "--name-only", ...nul]
  const { stdout } = changedNames(args, (argv, env) => spawnSync("git", ["-C", desk, ...argv], { encoding: "utf8", env }))
  assert.equal(stdout, git(desk, [...args.slice(0, 2), "--no-renames", ...nul]))
  const failed = { status: null, error: new Error("no Git") }
  assert.equal(changedNames(args, () => failed), failed)
})

test("#4101: a lock Desk can't find or look at gets no advice", async () => {
  const said = "fatal: Unable to create '/elsewhere/.git/index.lock': File exists."
  assert.equal(withLocksNamed(await mkTempRoot("desk-no-git-"), said, spawnSync), said)
  assert.equal(unownedLockAdvice("x".repeat(5000)), null)
})

test("#4101: a comparison still sees every kind of change, and starts no external diff program", async () => {
  const desk = await fresh()
  git(desk, ["config", "diff.external", "no-such-diff-program"])
  for (const [name, change] of [
    ["text.md", file => writeFileSync(file, "other\n")],
    ["image.bin", file => writeFileSync(file, "a\0c")],
    ["gone.md", file => unlinkSync(file)],
    ...(windows ? [] : [["mode.sh", file => chmodSync(file, 0o755)]]),
  ]) {
    await commit(desk, name, name.endsWith("bin") ? "a\0b" : `${name}\n`, name)
    const same = () => unchanged(args => runner(spawnSync, desk)(args))
    newTime(desk, name)
    assert.equal(same(), true, name)
    change(path.join(desk, name))
    assert.equal(same(), false, name)
    git(desk, ["checkout", "--", name])
  }
})

test("#4101: changed files in a subfolder are named from that folder when asked to be", async () => {
  const desk = await fresh()
  await commit(desk, "sub/text.md", "text\n", "a file in a folder")
  writeFileSync(path.join(desk, "sub", "text.md"), "other\n")
  const named = (...options) => changedNames(["diff", "--name-only", "-z", ...options, "--", "."], (argv, env) => spawnSync("git", ["-C", path.join(desk, "sub"), ...argv], { encoding: "utf8", env })).stdout
  assert.deepEqual([named(), named("--relative")], ["sub/text.md\0", "text.md\0"])
  assert.deepEqual(unstagedFiles(path.join(desk, "sub"), "sub/", ["."], spawnSync), ["sub/text.md"])
  const cutOff = { status: null, signal: "SIGTERM" }
  assert.equal(changedNames(["diff", "--name-only", "-z", "--relative", "--"], args => args[0] === "status" ? { status: 0, stdout: " M sub/text.md\0" } : cutOff), cutOff, "names aren't given from the wrong folder")
})

test("#4101: a comparison with the last commit counts staged changes too", async () => {
  const desk = await fresh()
  const call = (argv, env) => spawnSync("git", ["-C", desk, ...argv], { encoding: "utf8", env })
  const named = (...options) => changedNames(["diff", "--name-only", ...options, "-z", "--", "."], call)
  newTime(desk)
  assert.deepEqual([named("HEAD").status, named("HEAD").stdout], [0, ""])
  writeFileSync(path.join(desk, "held.md"), "staged\n")
  git(desk, ["add", "held.md"])
  assert.deepEqual([named().stdout, named("HEAD").stdout], ["", "held.md\0"])
})

test("#4101: a read keeps the Git settings its caller already passes", () => {
  const env = readOnlyEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "desk.kept", GIT_CONFIG_VALUE_0: "yes" })
  const config = key => spawnSync("git", ["config", "--get", key], { encoding: "utf8", env: { ...process.env, ...env } }).stdout.trim()
  assert.deepEqual([config("desk.kept"), config("diff.autoRefreshIndex")], ["yes", "false"])
})
