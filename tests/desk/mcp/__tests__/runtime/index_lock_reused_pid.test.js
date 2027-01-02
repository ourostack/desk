// #4966: the process number in a stopped Desk's lock can belong to another program by the time anyone looks. Windows gives numbers out again within
// milliseconds. Each case forces that: the lock a real stopped sync left gets the number of a process that started after it.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { mkTempRoot } from "../_temp_roots.js"
import { killAndWait } from "../_kill_and_wait.js"
import { commit, git, mkShared } from "./_sync_delivery.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { deskLock, holderIsAlive, lockIndex } from "../../../../../plugins/desk/mcp/src/util/index-lock.js"

const MODULE = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url).href
const indexOf = desk => path.join(desk, ".git", "index")
const lockOf = desk => `${indexOf(desk)}.lock`

// A sync that ends just before or just after Git writes the files.
function stopSync(desk, at) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process"
    import { catchUpBehind } from ${JSON.stringify(MODULE)}
    catchUpBehind({ root: process.cwd(), spawnGit(cmd, args, opts) {
      const writes = args.includes("read-tree") && args.includes("-u")
      if (writes && ${JSON.stringify(at)} === "before") process.exit(79)
      const result = spawnSync(cmd, args, opts)
      if (writes) process.exit(79)
      return result
    } })
  `], { cwd: desk, encoding: "utf8", timeout: 60_000, windowsHide: true })
}

// Linux and macOS say when a process started only to about a second.
async function laterProcess(t) {
  await sleep(1_300)
  const later = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true })
  t.after(() => killAndWait(later))
  await once(later, "spawn")
  return later.pid
}

/** A desk whose sync was stopped, and the process that now has that sync's number. */
async function stoppedThenReused(t, at) {
  process.env.XDG_STATE_HOME = await mkTempRoot("desk-reused-pid-state-")
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "z.txt", "two\n", "incoming")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  const stopped = stopSync(desk, at)
  assert.equal(stopped.status, 79, stopped.stderr)
  const left = deskLock(indexOf(desk))
  const pid = await laterProcess(t)
  writeFileSync(lockOf(desk), left.text.replaceAll(String(left.pid), String(pid)))
  utimesSync(lockOf(desk), left.at / 1000, left.at / 1000)
  if (existsSync(left.prepared)) renameSync(left.prepared, `${indexOf(desk)}.desk-${pid}`)
  assert.equal(deskLock(indexOf(desk)).pid, pid)
  return { desk, pid }
}

const leftovers = desk => git(desk, ["status", "--porcelain"]) + (existsSync(lockOf(desk)) ? "index.lock" : "")

for (const at of ["before", "after"]) {
  test(`#4966: the next sync catches up although another program has the stopped one's number (${at} the files were written)`, async t => {
    const { desk } = await stoppedThenReused(t, at)
    assert.deepEqual(catchUpBehind({ root: desk }).state, "caught_up")
    assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
    assert.equal(leftovers(desk), "")
  })

  // #4972 is this one: the second sync gave up before it reached the step it was to be stopped at, and exited 0.
  test(`#4966: a second sync gets as far as the first although another program has that one's number (${at})`, async t => {
    const { desk } = await stoppedThenReused(t, at)
    const again = stopSync(desk, at)
    assert.equal(again.status, 79, again.stderr)
  })
}

test("#4966: a save goes through although another program has the stopped sync's number", async t => {
  const { desk } = await stoppedThenReused(t, "after")
  const saved = await desk_save({ deskRoot: desk, input: { message: "save", files: [{ path: "saved.md", content: "saved\n" }] }, schedulePush: () => {} })
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(existsSync(lockOf(desk)), false)
})

test("#4966: a running Desk's lock is its own even if the clock was put back since it started", async t => {
  const index = path.join(await mkTempRoot("desk-lock-clock-"), "index")
  const late = performance.timeOrigin - 3_600_000
  const clock = t.mock.method(Date, "now", () => late)
  assert.equal(lockIndex(index, "archiving in this checkout"), "locked")
  clock.mock.restore()
  assert.ok(lstatSync(`${index}.lock`).mtimeMs >= performance.timeOrigin)
  assert.equal(holderIsAlive(deskLock(index)), true)
  rmSync(`${index}.lock`)
})

test("#4966: a lock counts as held when nobody can say when its process started, and a waiting save asks only once", () => {
  const held = { pid: process.ppid, text: "a lock of this test", at: Date.now() }
  let asked = 0
  const answer = started => () => { asked += 1; return started }
  assert.equal(holderIsAlive(held, answer(null)), true)
  assert.equal(holderIsAlive(held, answer(held.at + 1)), true, "the answer is kept for a moment")
  assert.equal(asked, 1)
  const later = { ...held, at: held.at + 1 }
  assert.equal(holderIsAlive(later, answer(later.at)), true)
  assert.equal(asked, 2, "another lock is asked about again")
  const old = { ...held, at: held.at + 2 }
  assert.equal(holderIsAlive(old, answer(old.at + 1)), false)
  assert.equal(holderIsAlive(old, answer(null)), false, "a lock older than its process stays one")
  assert.equal(asked, 3)
})
