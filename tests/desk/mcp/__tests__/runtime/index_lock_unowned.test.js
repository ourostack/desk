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
import { runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { logAlreadyDirty } from "../../../../../plugins/desk/mcp/src/tools/task-log.js"
import { hasUnstagedWork } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { unownedLockAdvice } from "../../../../../plugins/desk/mcp/src/util/index-lock.js"
import { changedNames, readOnlyEnv } from "../../../../../plugins/desk/mcp/src/util/read-only-git.js"

// An index lock that names nobody (#4101): Desk's reads never leave one, and a save that meets one says what to do and leaves it alone.

const lockOf = desk => path.join(desk, ".git", "index.lock")
const saveTo = (desk, name) => desk_save({ deskRoot: desk, input: { message: `save ${name}`, files: [{ path: name, content: `${name}\n` }] }, schedulePush: () => {} })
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

for (const command of ["status", "diff"]) test(`#4101: a save after a killed \`git ${command}\` says what holds the index and what to do, and goes in when it is made again`, { skip: windows && "a killed git.exe leaves its real Git running" }, async (t) => {
  const desk = await fresh()
  const running = await gitHoldingLock(desk, command)
  await running.kill()
  if (!running.holds && command === "status") return t.skip("this Git takes the lock only while it writes the index")
  const { ino, mtime, size } = lstatSync(lockOf(desk))
  assert.equal(size, 0)

  const refused = await saveTo(desk, "saved.md")
  assert.notEqual(refused.status, "committed")
  assert.match(refused.next, /Follow what commit\.reason says about the lock, then make the same call again/u)
  const { reason } = refused.commit
  assert.match(reason, /index\.lock', an empty file last changed \d+ seconds? ago, at /u)
  assert.ok(reason.includes(mtime.toISOString()), reason)
  assert.match(reason, /wait a minute and save again\. If it is still there, run lsof '?.*index\.lock'?\. If that prints nothing .*move that file out of the \.git folder and save again/u)
  assert.equal(lstatSync(lockOf(desk)).ino, ino)
  assert.equal(readFileSync(path.join(desk, "saved.md"), "utf8"), "saved.md\n")

  unlinkSync(lockOf(desk))
  assert.equal((await saveTo(desk, "saved.md")).status, "committed")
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

test("#4101: the advice fits the lock and the system, and a lock that names a Desk gets none", async () => {
  const index = path.join(await mkTempRoot("desk-index-lock-"), "index")
  const lock = `${index}.lock`
  assert.equal(unownedLockAdvice(index), null)
  writeFileSync(lock, "DIRC")
  for (const [ago, words] of [[1000, "1 second"], [90_000, "1 minute"], [3 * 3_600_000, "3 hours"], [3 * 86_400_000, "3 days"], [-60_000, "0 seconds"]]) {
    utimesSync(lock, new Date(), new Date(Date.now() - ago - (ago > 0 ? 200 : 0)))
    assert.ok(unownedLockAdvice(index).includes(`a file of 4 bytes last changed ${words} ago`), unownedLockAdvice(index))
  }
  assert.match(unownedLockAdvice(index, "win32"), /run tasklist \/FI "IMAGENAME eq git\.exe"\. If that lists no git\.exe and /u)
  assert.match(unownedLockAdvice(index, "linux"), /run lsof '?/u)
  writeFileSync(lock, `Desk process 123 is moving this checkout to ${"a".repeat(40)}. Its prepared index is index.desk-123.\n`)
  assert.equal(unownedLockAdvice(index), null)
})

// A Git that takes the index lock to save new file times also rewrites the index, whichever version it is.
for (const [name, read] of [
  ["the log check", desk => logAlreadyDirty(desk, "held.md", spawnSync)],
  ["the tidy check", desk => uncommittedPaths(desk, ".")],
  ["the check for unstaged work", desk => hasUnstagedWork(desk, ["held.md"], (...args) => spawnSync(...args))],
  ["sync's status", desk => runner(spawnSync, desk)(["status", "--porcelain"])],
  ["sync's comparison", desk => runner(spawnSync, desk)(["--no-optional-locks", "diff", "--quiet"])],
]) test(`#4101: ${name} doesn't take the index lock, and a new time alone is no change`, async () => {
  const desk = await fresh()
  newTime(desk)
  const index = () => readFileSync(path.join(desk, ".git", "index"))
  const before = index()
  const answer = read(desk)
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

test("#4101: a read keeps the Git settings its caller already passes", () => {
  const env = readOnlyEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "desk.kept", GIT_CONFIG_VALUE_0: "yes" })
  const config = key => spawnSync("git", ["config", "--get", key], { encoding: "utf8", env: { ...process.env, ...env } }).stdout.trim()
  assert.deepEqual([config("desk.kept"), config("diff.autoRefreshIndex")], ["yes", "false"])
})
