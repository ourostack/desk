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
import { logAlreadyDirty } from "../../../../../plugins/desk/mcp/src/tools/task-log.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { track_create } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { hasUnstagedWork } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { indexLockAdvice, namesIndexLock, unownedLockAdvice } from "../../../../../plugins/desk/mcp/src/util/index-lock.js"
import { COMPARE, changedNames, readOnlyEnv } from "../../../../../plugins/desk/mcp/src/util/read-only-git.js"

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
  return desk
}
const newTime = (desk, name = "held.md") => utimesSync(path.join(desk, name), new Date(), new Date(Date.now() + 86_400_000))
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
    git(desk, ["config", "filter.hold.clean", "if test -e .git/index.lock; then : > .git/held; while test -e .git/held; do sleep 0.1; done; fi; cat"])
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
  assert.match(reason, /look again in a minute\. If it is still there, run lsof -a -c git -d cwd, .*move that file out of the \.git folder\.$/u)
  assert.equal(lstatSync(lockOf(desk)).ino, ino)
  assert.equal(readFileSync(path.join(desk, "saved.md"), "utf8"), "saved.md\n")

  unlinkSync(lockOf(desk))
  assert.equal((await finishSteps(desk, refused.commit.route_around)).status, "committed")
  assert.equal((await runPushWorker({ root: desk, clock: { sleep: async () => {} } })).result, "ok")
  assert.equal(git(desk, ["show", "origin/main:saved.md"]), "saved.md\n")
})

test("#4101: a running Git's index lock is left alone, and the save goes in once that Git is done", { skip: windows && "the content filter needs a POSIX shell" }, async () => {
  const desk = await fresh()
  const running = await gitHoldingLock(desk, "diff")
  assert.equal(running.holds, true)
  const { ino } = lstatSync(lockOf(desk))
  assert.notEqual((await saveTo(desk, "saved.md")).status, "committed")
  assert.equal(lstatSync(lockOf(desk)).ino, ino)
  await running.finish()
  assert.equal(existsSync(lockOf(desk)), false)
  const saved = await saveTo(desk, "saved.md")
  assert.equal(saved.status, "committed", JSON.stringify(saved))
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
  for (const answer of [saved, track]) assert.match(answer.next ?? answer.commit.next, /run (?:commit\.)?route_around\.steps now, in order/u)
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

const deskHolds = (desk, pid, kind = "moving") => writeFileSync(lockOf(desk), `Desk process ${pid} is ${kind} this checkout to ${git(desk, ["rev-parse", "HEAD"]).trim()}. Its prepared index is index.desk-${pid}.\n`)

for (const [kind, words] of [["moving", "updating"], ["repairing", "repairing"]]) test(`#4121: a save beside a running Desk ${words} the checkout leaves its lock and says how to save once it has finished`, async () => {
  const desk = await fresh()
  deskHolds(desk, process.ppid, kind)
  const { ino } = lstatSync(lockOf(desk))
  const refused = await saveTo(desk, "saved.md")
  assert.notEqual(refused.status, "committed")
  assert.equal(lstatSync(lockOf(desk)).ino, ino)
  assert.ok(refused.commit.reason.includes(`Desk process ${process.ppid} is ${words} this checkout and holds '${lockOf(desk)}'`), refused.commit.reason)
  assert.match(refused.commit.reason, /removes the lock itself when it finishes/u)
  assert.equal(/move the file out of the \.git folder/u.test(refused.commit.reason), kind === "moving")
  assert.equal(refused.commit.route_around.held, undefined)
  assert.match(refused.next, /run commit\.route_around\.steps now, in order/u)
  assert.match(refused.commit.route_around.steps[1].step, /^Go on only once the index\.lock named in the reason is gone, and then do step 1 again/u)

  // The steps save what the file holds by then, so an edit made while waiting stays.
  unlinkSync(lockOf(desk))
  writeFileSync(path.join(desk, "saved.md"), "saved.md\nadded while waiting\n")
  assert.equal((await finishSteps(desk, refused.commit.route_around)).status, "committed")
  assert.equal(git(desk, ["show", "HEAD:saved.md"]), "saved.md\nadded while waiting\n")
})

for (const [what, paths] of [["a deleted file", ["held.md"]], ["the whole desk", ["."]]]) test(`#4121: a save of ${what} beside a running Desk gets steps that commit it`, async () => {
  const desk = await fresh()
  unlinkSync(path.join(desk, "held.md"))
  deskHolds(desk, process.ppid)
  const refused = await desk_save({ deskRoot: desk, input: { message: "delete it", paths }, schedulePush: () => {} })
  unlinkSync(lockOf(desk))
  const route = refused.commit.route_around
  for (const [command, ...args] of route.steps[0].argv) assert.equal(spawnSync(command, args).status, 0, args.join(" "))
  assert.equal((await finishSteps(desk, route)).status, "committed")
  assert.equal(git(desk, ["ls-tree", "--name-only", "HEAD", "held.md"]), "")
})

test("#4121: a lock that goes just after it refused a save gets the same steps, and only when it was the one that refused", async () => {
  const index = path.join(await mkTempRoot("desk-index-lock-"), "index")
  assert.equal(namesIndexLock(indexLockAdvice(index, true)), true)
  assert.equal(indexLockAdvice(index, false), null)
  // A dead Desk's lock is cleared by the next save, so nobody is told to wait for it.
  writeFileSync(`${index}.lock`, `Desk process ${2 ** 30} is moving this checkout to ${"a".repeat(40)}. Its prepared index is index.desk-${2 ** 30}.\n`)
  assert.equal(indexLockAdvice(index, true), null)
})

test("#4121: a save that may not write to .git isn't told to save again", { skip: windows || process.getuid() === 0 }, async () => {
  const desk = await fresh()
  const { mode } = lstatSync(path.join(desk, ".git"))
  chmodSync(path.join(desk, ".git"), 0o555)
  try {
    const refused = await saveTo(desk, "saved.md")
    assert.match(refused.commit.reason, /index\.lock': Permission denied/u)
    assert.equal(namesIndexLock(refused.commit.reason), false, refused.commit.reason)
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
  ["the log check", desk => logAlreadyDirty(desk, "held.md", spawnSync)],
  ["the tidy check", desk => uncommittedPaths(desk, ".")],
  ["the check for unstaged work", desk => hasUnstagedWork(desk, ["held.md"], (...args) => spawnSync(...args))],
  ["the lane check", async desk => (await hostLanes(process.env).git(desk, ["status", "--porcelain"])).stdout],
  ["sync's status", desk => runner(spawnSync, desk)(["status", "--porcelain"])],
  ["sync's comparison", desk => runner(spawnSync, desk)(["--no-optional-locks", ...COMPARE])],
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
  newTime(desk, "time.md")
  const args = ["diff", "--name-only", ...nul]
  const { stdout } = changedNames(args, (argv, env) => spawnSync("git", ["-C", desk, ...argv], { encoding: "utf8", env }))
  assert.equal(stdout, git(desk, [...args.slice(0, 2), "--no-renames", ...nul]))
  const failed = { status: null, error: new Error("no Git") }
  assert.equal(changedNames(args, () => failed), failed)
})

test("#4101: a comparison still sees every kind of change", async () => {
  const desk = await fresh()
  for (const [name, change] of [
    ["text.md", file => writeFileSync(file, "other\n")],
    ["image.bin", file => writeFileSync(file, "a\0c")],
    ["gone.md", file => unlinkSync(file)],
    ...(windows ? [] : [["mode.sh", file => chmodSync(file, 0o755)]]),
  ]) {
    await commit(desk, name, name.endsWith("bin") ? "a\0b" : `${name}\n`, name)
    const compare = () => runner(spawnSync, desk)([...COMPARE, "--", name]).status
    assert.equal(compare(), 0, name)
    change(path.join(desk, name))
    assert.equal(compare(), 1, name)
  }
})

test("#4101: a read keeps the Git settings its caller already passes", () => {
  const env = readOnlyEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "desk.kept", GIT_CONFIG_VALUE_0: "yes" })
  const config = key => spawnSync("git", ["config", "--get", key], { encoding: "utf8", env: { ...process.env, ...env } }).stdout.trim()
  assert.deepEqual([config("desk.kept"), config("diff.autoRefreshIndex")], ["yes", "false"])
})
