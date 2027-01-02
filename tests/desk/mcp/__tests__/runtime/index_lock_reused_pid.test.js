// #4966: Windows can give the process number in a stopped Desk's lock to another program before anyone looks at the lock. Each case forces that: the
// Desk that is stopped runs under the number of a process that is running all along, so its lock names a live process from its first moment.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { killAndWait } from "../_kill_and_wait.js"
import { commit, git, mkShared } from "./_sync_delivery.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { clearDeadLock, deskLock, lockIndex, unlockIndex } from "../../../../../plugins/desk/mcp/src/util/index-lock.js"

const windowsOnly = { skip: process.platform !== "win32" && "only Windows gives a number out again this soon" }
const DELIVER = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url).href
const LOCK = new URL("../../../../../plugins/desk/mcp/src/util/index-lock.js", import.meta.url).href
const indexOf = desk => path.join(desk, ".git", "index")
const lockOf = desk => `${indexOf(desk)}.lock`
const lockFiles = desk => readdirSync(path.join(desk, ".git")).filter(name => name.startsWith("index."))
const gitIn = desk => args => spawnSync("git", ["-C", desk, ...args], { encoding: "utf8" })

// A sync under the number `pid` that ends just before or just after Git writes the files.
function stopSync(desk, at, pid) {
  const stopped = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process"
    Object.defineProperty(process, "pid", { value: ${pid} })
    const { catchUpBehind } = await import(${JSON.stringify(DELIVER)})
    catchUpBehind({ root: process.cwd(), spawnGit(cmd, args, opts) {
      const writes = args.includes("read-tree") && args.includes("-u")
      if (writes && ${JSON.stringify(at)} === "before") process.exit(79)
      const result = spawnSync(cmd, args, opts)
      if (writes) process.exit(79)
      return result
    } })
  `], { cwd: desk, encoding: "utf8", timeout: 60_000, windowsHide: true })
  assert.equal(stopped.status, 79, stopped.stderr)
  assert.equal(deskLock(indexOf(desk)).pid, pid)
}

async function behind() {
  process.env.XDG_STATE_HOME = await mkTempRoot("desk-reused-pid-state-")
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "z.txt", "two\n", "incoming")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  return desk
}

for (const at of ["before", "after"]) for (const [whose, pid] of [["another program", process.ppid], ["this very Desk", process.pid]]) {
  test(`#4966: the next sync catches up when ${whose} has the stopped one's number (${at} the files were written)`, windowsOnly, async () => {
    const desk = await behind()
    stopSync(desk, at, pid)
    // #4972: a second sync that is to be stopped too gets as far as the first, and doesn't give up at its lock.
    stopSync(desk, at, pid)
    assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
    assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
    assert.equal(git(desk, ["status", "--porcelain"]), "")
    assert.deepEqual(lockFiles(desk), [])
  })
}

test("#4966: a save goes through when another program has the stopped sync's number", windowsOnly, async () => {
  const desk = await behind()
  stopSync(desk, "after", process.ppid)
  const saved = await desk_save({ deskRoot: desk, input: { message: "save", files: [{ path: "saved.md", content: "saved\n" }] }, schedulePush: () => {} })
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(existsSync(lockOf(desk)), false)
})

test("#4966: the next Desk to take the lock removes what stopped ones left, and keeps what a running one has open", windowsOnly, async () => {
  const desk = await behind()
  stopSync(desk, "before", process.ppid)
  const [left] = lockFiles(desk).filter(name => name.includes("holder"))
  assert.ok(left)
  // As an older Desk clears it: the lock goes, and it doesn't know of the file.
  renameSync(lockOf(desk), path.join(desk, ".git", "gone"))
  assert.equal(lockIndex(indexOf(desk), "archiving in this checkout"), "locked")
  const now = lockFiles(desk).filter(name => name.includes("holder"))
  assert.equal(now.length, 1)
  assert.notEqual(now[0], left)
  unlockIndex(indexOf(desk))
  assert.deepEqual(lockFiles(desk).filter(name => name.includes("holder") || name === "index.lock"), [])
})

test("#4966: a lock the same Desk takes again while a stopped one's is being cleared is given back with its prepared index", async () => {
  const desk = await behind()
  const prepared = `${indexOf(desk)}.desk-${2 ** 30}`
  const repairing = `Desk process ${2 ** 30} is repairing this checkout to ${git(desk, ["rev-parse", "HEAD"]).trim()}. Its prepared index is index.desk-${2 ** 30}.\n`
  writeFileSync(lockOf(desk), repairing)
  const first = deskLock(indexOf(desk)).made
  // The clearer asks Git about a repair only after it has read the lock, so that is where the lock is replaced.
  let replaced = false
  clearDeadLock(args => {
    if (!replaced) {
      replaced = true
      renameSync(lockOf(desk), path.join(desk, ".git", "gone"))
      writeFileSync(lockOf(desk), repairing)
      writeFileSync(prepared, "theirs\n")
    }
    return gitIn(desk)(args)
  }, indexOf(desk))
  assert.ok(replaced)
  assert.notEqual(deskLock(indexOf(desk)).made, first)
  assert.equal(readFileSync(lockOf(desk), "utf8"), repairing)
  assert.equal(readFileSync(prepared, "utf8"), "theirs\n")
})

test("#4966: a lock stays while the Desk that made it runs, and goes once it has ended", async t => {
  const desk = await behind()
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `
    const { lockIndex } = await import(${JSON.stringify(LOCK)})
    console.log(lockIndex(${JSON.stringify(indexOf(desk))}, "archiving in this checkout"))
    setInterval(() => {}, 1000)
  `], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true })
  t.after(() => killAndWait(holder))
  assert.equal(String((await once(holder.stdout, "data"))[0]).trim(), "locked")
  const text = readFileSync(lockOf(desk), "utf8")
  for (let look = 0; look < 3; look += 1) {
    clearDeadLock(gitIn(desk), indexOf(desk))
    assert.equal(catchUpBehind({ root: desk }).state, "behind")
    assert.equal(readFileSync(lockOf(desk), "utf8"), text)
  }
  await killAndWait(holder)
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual(lockFiles(desk), [])
})

test("#4966: an older Desk's lock, which has nothing beside it, stays while a process with its number runs", async () => {
  const desk = await behind()
  const text = `Desk process ${process.ppid} is archiving in this checkout. Its prepared index is index.desk-${process.ppid}.\n`
  writeFileSync(lockOf(desk), text)
  clearDeadLock(gitIn(desk), indexOf(desk))
  assert.equal(readFileSync(lockOf(desk), "utf8"), text)
})

test("#4966: taking and giving back the lock leaves nothing behind, and a second try while it is held leaves nothing either", async () => {
  const index = path.join(await mkTempRoot("desk-lock-"), "index")
  const files = () => readdirSync(path.dirname(index)).sort()
  for (let again = 0; again < 2; again += 1) {
    assert.equal(lockIndex(index, "archiving in this checkout"), "locked")
    assert.equal(lockIndex(index, "archiving in this checkout"), "held")
    clearDeadLock(() => assert.fail("no Git is asked about our own lock"), index)
    assert.equal(existsSync(`${index}.lock`), true)
    unlockIndex(index)
    assert.deepEqual(files(), [])
  }
})
