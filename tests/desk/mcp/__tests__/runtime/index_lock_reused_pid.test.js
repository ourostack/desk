// #4966: Windows can give the process number in a stopped Desk's lock to another program before anyone looks at the lock. The cases that only run there force that: the
// Desk that is stopped runs under the number of a process that is running all along, so its lock names a live process from its first moment.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs, { chmodSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { mkTempRoot } from "../_temp_roots.js"
import { killAndWait } from "../_kill_and_wait.js"
import { commit, git, mkShared } from "./_sync_delivery.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { clearDeadLock, deskLock, holderRuns, lockIndex, releaseHolder, unlockIndex } from "../../../../../plugins/desk/mcp/src/util/index-lock.js"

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

test("#4966: the next Desk to take the lock removes what stopped ones left", windowsOnly, async () => {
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

for (const when of ["before the last look", "right before it is taken away"]) {
  test(`#4966: a lock that replaces a stopped Desk's ${when} stays, with its prepared index`, async t => {
    const desk = await behind()
    const index = indexOf(desk)
    const text = `Desk process ${2 ** 30} is repairing this checkout to ${git(desk, ["rev-parse", "HEAD"]).trim()}. Its prepared index is index.desk-${2 ** 30}.\n`
    writeFileSync(lockOf(desk), text)
    const first = deskLock(index).made
    // Long enough for a disk that keeps time in steps.
    await sleep(50)
    let replaced = 0
    const replace = () => {
      replaced += 1
      rmSync(lockOf(desk))
      writeFileSync(lockOf(desk), text)
      writeFileSync(`${index}.desk-${2 ** 30}`, "theirs\n")
    }
    const rename = fs.renameSync
    let taken = false
    t.mock.method(fs, "renameSync", (from, to) => {
      if (from === lockOf(desk)) {
        taken = true
        if (when !== "before the last look") replace()
      }
      return rename(from, to)
    })
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
    // The branch hasn't moved yet, so clearing doesn't install the prepared index.
    clearDeadLock(args => {
      if (args.includes("merge-base")) {
        if (when === "before the last look") replace()
        return { status: 1 }
      }
      return gitIn(desk)(args)
    }, index)
    assert.equal(replaced, 1)
    assert.equal(taken, when !== "before the last look")
    assert.notEqual(deskLock(index).made, first)
    assert.equal(readFileSync(lockOf(desk), "utf8"), text)
    assert.equal(readFileSync(`${index}.desk-${2 ** 30}`, "utf8"), "theirs\n")
  })
}

test("#4966: a lock in a folder nobody can write is still answered with that error", { skip: process.platform === "win32" || process.getuid() === 0 }, async () => {
  const folder = await mkTempRoot("desk-lock-read-only-")
  writeFileSync(path.join(folder, "index.lock"), "")
  chmodSync(folder, 0o555)
  try { assert.equal(lockIndex(path.join(folder, "index"), "archiving in this checkout").code, "EACCES") } finally { chmodSync(folder, 0o755) }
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

test("#4966: a lock somebody took away and this Desk takes again leaves nothing held open, and one kept on purpose is given up", async () => {
  const index = path.join(await mkTempRoot("desk-lock-taken-again-"), "index")
  const files = () => readdirSync(path.dirname(index)).sort()
  assert.equal(lockIndex(index, "archiving in this checkout"), "locked")
  rmSync(`${index}.lock`)
  assert.equal(lockIndex(index, "archiving in this checkout"), "locked")
  unlockIndex(index)
  assert.deepEqual(files(), [])
  assert.equal(lockIndex(index, "archiving in this checkout"), "locked")
  releaseHolder(index)
  assert.deepEqual(files(), ["index.lock"])
  rmSync(`${index}.lock`)
})

test("#4966: a lock that can't be given back stays this Desk's, and is given back once it can be", async t => {
  const index = path.join(await mkTempRoot("desk-lock-stuck-"), "index")
  assert.equal(lockIndex(index, "archiving in this checkout"), "locked")
  const remove = fs.rmSync
  t.mock.method(fs, "rmSync", (file, ...rest) => {
    if (file === `${index}.lock`) throw Object.assign(new Error("busy"), { code: "EIO" })
    return remove(file, ...rest)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  assert.throws(() => unlockIndex(index), { code: "EIO" })
  assert.equal(existsSync(`${index}.lock`), true)
  assert.equal(lockIndex(index, "archiving in this checkout"), "held")
  t.mock.restoreAll()
  syncBuiltinESMExports()
  unlockIndex(index)
  assert.deepEqual(readdirSync(path.dirname(index)), [])
})

test("#4966: what a stopped Desk with this number left never makes this Desk's lock look ended", windowsOnly, async () => {
  const desk = await behind()
  const index = indexOf(desk)
  // Stopped right after it took the lock, so its claim is still a second name of it. Somebody then removes the lock.
  const stopped = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs"
    import { syncBuiltinESMExports } from "node:module"
    Object.defineProperty(process, "pid", { value: ${process.pid} })
    const link = fs.linkSync
    fs.linkSync = (from, to) => { link(from, to); process.exit(79) }
    syncBuiltinESMExports()
    const { lockIndex } = await import(${JSON.stringify(LOCK)})
    lockIndex(${JSON.stringify(index)}, "archiving in this checkout")
  `], { encoding: "utf8", windowsHide: true })
  assert.equal(stopped.status, 79, stopped.stderr)
  const [old] = lockFiles(desk).filter(name => name.includes("holder"))
  rmSync(lockOf(desk))
  assert.ok(existsSync(`${index}.desk-${process.pid}-claim`))
  assert.equal(lockIndex(index, "archiving in this checkout"), "locked")
  const now = lockFiles(desk).filter(name => name.includes("holder"))
  assert.equal(now.length, 1)
  assert.notEqual(now[0], old)
  assert.equal(holderRuns(index, deskLock(index)), true)
  clearDeadLock(gitIn(desk), index)
  assert.equal(existsSync(lockOf(desk)), true)
  unlockIndex(index)
  assert.deepEqual(lockFiles(desk), [])
})

test("#4966: clearing a stopped Desk's lock removes the file beside it, twice in a row too", windowsOnly, async () => {
  const desk = await behind()
  for (let again = 0; again < 2; again += 1) {
    stopSync(desk, "before", process.ppid)
    clearDeadLock(gitIn(desk), indexOf(desk))
    assert.deepEqual(lockFiles(desk).filter(name => name.includes("holder") || name === "index.lock"), [])
  }
})
