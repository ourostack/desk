import { test } from "node:test"
import { strict as assert } from "node:assert"
import fsModule, { copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import * as path from "node:path"
import { once } from "node:events"
import { spawn, spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { commit, git, mkShared } from "./_sync_delivery.js"
import { fastGitAnswer } from "../../../../../plugins/desk/mcp/src/runtime/fast-refs.js"
import { runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { withBranchLock } from "../../../../../plugins/desk/mcp/src/util/branch-lock.js"

// The branch's own lock (#4088): what a dead Desk leaves is cleared, and anyone else's is kept and named.

const source = file => JSON.stringify(new URL(`../../../../../plugins/desk/mcp/src/${file}`, import.meta.url).href)
const branch = desk => path.join(desk, ".git", "refs", "heads", "main")
const lockOf = desk => `${branch(desk)}.lock`
const lockName = path.join(".git", "refs", "heads", "main.lock")
const records = desk => readdirSync(path.join(desk, ".git", "desk-branch-locks"))
const head = desk => git(desk, ["rev-parse", "HEAD"]).trim()
const saveTo = (desk, name) => desk_save({ deskRoot: desk, input: { message: `save ${name}`, files: [{ path: name, content: `${name}\n` }] }, schedulePush: () => {} })
async function fresh() {
  process.env.XDG_STATE_HOME = await mkTempRoot("desk-branch-lock-state-")
  return (await mkShared()).desk
}
const node = script => [process.execPath, ["--input-type=module", "-e", script]]

// A Desk that dies while it holds the branch's lock, after its commit was made and before the branch moved.
function killSave(desk, name) {
  const before = head(desk)
  spawnSync(...node(`
    import fs from "node:fs"
    import { syncBuiltinESMExports } from "node:module"
    import { desk_save } from ${source("tools/desk-save.js")}
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(branch(desk))}) process.kill(process.pid, "SIGKILL")
      return rename(from, to)
    }
    syncBuiltinESMExports()
    await desk_save({ deskRoot: ${JSON.stringify(desk)}, input: { message: ${JSON.stringify(`save ${name}`)}, files: [{ path: ${JSON.stringify(name)}, content: ${JSON.stringify(`${name}\n`)} }] }, schedulePush: () => {} })
  `), { timeout: 120_000, windowsHide: true })
  assert.equal(existsSync(lockOf(desk)), true)
  assert.equal(head(desk), before)
}

// A running Desk that holds the lock until it is killed.
async function holdLock(desk) {
  const child = spawn(...node(`
    import { withBranchLock } from ${source("util/branch-lock.js")}
    withBranchLock({ commonDir: ${JSON.stringify(path.join(desk, ".git"))}, file: ${JSON.stringify(branch(desk))}, commit: ${JSON.stringify(head(desk))} }, () => {
      process.stdout.write("held")
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    })
  `), { stdio: ["ignore", "pipe", "inherit"], windowsHide: true })
  await once(child.stdout, "data")
  return async () => {
    child.kill("SIGKILL")
    await once(child, "exit")
  }
}

test("#4088: a save whose Desk was killed holding the branch's lock is committed when it is made again", async () => {
  const desk = await fresh()
  killSave(desk, "saved.md")
  const saved = await saveTo(desk, "saved.md")
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(existsSync(lockOf(desk)), false)
  assert.deepEqual(records(desk), [])
})

test("#4088: a running Desk's branch lock is kept and named, and once that Desk is dead the next sync publishes the save it stopped", async () => {
  const desk = await fresh()
  const kill = await holdLock(desk)
  const before = head(desk)
  const { ino } = lstatSync(lockOf(desk))
  const sync = () => runPushWorker({ root: desk, clock: { sleep: async () => {} } })
  const refused = await saveTo(desk, "waiting.md")
  assert.notEqual(refused.status, "committed")
  assert.ok(refused.commit.reason.includes(lockName), JSON.stringify(refused))
  await sync()
  assert.equal(lstatSync(lockOf(desk)).ino, ino)
  assert.equal(head(desk), before)

  await kill()
  assert.equal((await sync()).result, "ok")
  assert.equal(git(desk, ["show", "origin/main:waiting.md"]), "waiting.md\n")
  assert.equal(existsSync(lockOf(desk)), false)
  assert.deepEqual(records(desk), [])
})

test("#4088: a deletion, which Git commits itself, also gets past a dead Desk's lock", async () => {
  const desk = await fresh()
  await commit(desk, "gone.md", "going\n", "a file to delete")
  const kill = await holdLock(desk)
  await kill()
  unlinkSync(path.join(desk, "gone.md"))
  const saved = await desk_save({ deskRoot: desk, input: { message: "delete it", paths: ["gone.md"] }, schedulePush: () => {} })
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(existsSync(lockOf(desk)), false)
})

for (const alongside of [false, true]) test(`#4088: another Git's branch lock is kept, and the reply names it${alongside ? " when the index is locked too" : ""}`, async () => {
  const desk = await fresh()
  const before = head(desk)
  writeFileSync(lockOf(desk), "")
  if (alongside) writeFileSync(path.join(desk, ".git", "index.lock"), "")
  const { mtime } = lstatSync(lockOf(desk))
  const refused = await saveTo(desk, "saved.md")
  assert.notEqual(refused.status, "committed")
  const { reason } = refused.commit
  assert.ok(reason.includes(`${lockName}', last changed at ${mtime.toISOString()}`), reason)
  assert.match(reason, /move that file aside and save again/u)
  assert.equal(readFileSync(lockOf(desk), "utf8"), "")
  assert.equal(head(desk), before)
})

for (const [name, change] of [
  ["replaced by a copy", desk => {
    const copy = `${lockOf(desk)}-copy`
    copyFileSync(lockOf(desk), copy)
    fsModule.renameSync(copy, lockOf(desk))
  }],
  ["written to since", desk => writeFileSync(lockOf(desk), "another writer\n")],
  ["taken on another machine", desk => {
    const folder = path.join(desk, ".git", "desk-branch-locks")
    const [record] = readdirSync(folder)
    fsModule.renameSync(path.join(folder, record), path.join(folder, record.replace(/-[0-9a-f]{16}-/u, `-${"0".repeat(16)}-`)))
  }],
]) test(`#4088: a dead Desk's lock that was ${name} is kept`, async () => {
  const desk = await fresh()
  await (await holdLock(desk))()
  change(desk)
  const lock = readFileSync(lockOf(desk), "utf8")
  assert.notEqual((await saveTo(desk, "saved.md")).status, "committed")
  assert.equal(readFileSync(lockOf(desk), "utf8"), lock)
})

const move = (desk, commit, from, message = "commit: one") => fastGitAnswer(desk, ["update-ref", "-m", message, "refs/heads/main", commit, from])
const spare = desk => git(desk, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "spare"]).trim()

test("#4088: Desk moves the branch and writes both reflogs as Git does", async () => {
  const desk = await fresh()
  const [from, to] = [head(desk), spare(desk)]
  const logs = () => ["logs/HEAD", "logs/refs/heads/main"].map(log => readFileSync(path.join(desk, ".git", log), "utf8").trimEnd().split("\n").at(-1).replace(/> \d+ /u, "> "))
  const message = "commit:  a \t message "
  git(desk, ["update-ref", "-m", message, "refs/heads/main", to, from])
  const byGit = logs()
  git(desk, ["update-ref", "refs/heads/main", from])
  for (const packed of [false, true]) {
    if (packed) git(desk, ["pack-refs", "--all"])
    assert.equal(move(desk, to, from, message).status, 0)
    assert.equal(head(desk), to)
    assert.deepEqual(logs(), byGit)
    git(desk, ["update-ref", "refs/heads/main", from])
  }
  const refused = move(desk, to, to)
  assert.match(refused.stderr, /cannot lock ref/u)
  assert.equal(head(desk), from)
  assert.deepEqual(records(desk), [])
})

test("#4088: Desk leaves the branch to Git where the repository has its own rules for refs", async () => {
  const desk = await fresh()
  const [from, to] = [head(desk), spare(desk)]
  const left = () => {
    assert.equal(move(desk, to, from), null)
    assert.equal(head(desk), from)
    assert.equal(existsSync(lockOf(desk)), false)
  }
  for (const file of ["hooks/reference-transaction", "HEAD.lock"]) {
    await fsModule.promises.mkdir(path.join(desk, ".git", "hooks"), { recursive: true })
    writeFileSync(path.join(desk, ".git", file), "")
    left()
    unlinkSync(path.join(desk, ".git", file))
  }
  for (const setting of ["core.sharedRepository=group", "core.logAllRefUpdates=false"]) {
    const [key, value] = setting.split("=")
    git(desk, ["config", key, value])
    left()
    git(desk, ["config", "--unset-all", key])
  }
  assert.equal(fastGitAnswer(desk, ["update-ref", "-m", "new", "refs/heads/new", to, from]), null)
  assert.equal(fastGitAnswer(desk, ["update-ref", "-m", "no identity", "refs/heads/main", to, from], undefined, { ...process.env, GIT_COMMITTER_DATE: "never" }), null)
})

test("#4088: on a disk without hard links the save goes through Git", async (t) => {
  const desk = await fresh()
  t.mock.method(fsModule, "linkSync", () => { throw Object.assign(new Error("no links"), { code: "EPERM" }) })
  syncBuiltinESMExports()
  try {
    assert.equal(move(desk, spare(desk), head(desk)), null)
    assert.equal((await saveTo(desk, "saved.md")).status, "committed")
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.deepEqual(records(desk), [])
})

test("#4088: a Desk killed just after the branch moved leaves nothing that stops or outlasts the next save", async () => {
  const desk = await fresh()
  const to = spare(desk)
  spawnSync(...node(`
    import { withBranchLock } from ${source("util/branch-lock.js")}
    withBranchLock({ commonDir: ${JSON.stringify(path.join(desk, ".git"))}, file: ${JSON.stringify(branch(desk))}, commit: ${JSON.stringify(to)} }, (install) => {
      install()
      process.kill(process.pid, "SIGKILL")
    })
  `), { timeout: 60_000, windowsHide: true })
  assert.equal(head(desk), to)
  assert.equal(records(desk).length, 1)
  for (const name of ["one.md", "two.md"]) assert.equal((await saveTo(desk, name)).status, "committed")
  assert.deepEqual(records(desk), [])
})

test("#4088: a move that fails gives the lock back", async () => {
  const desk = await fresh()
  const failing = () => withBranchLock({ commonDir: path.join(desk, ".git"), file: branch(desk), commit: head(desk) }, () => { throw new Error("stopped") })
  assert.throws(failing, /stopped/u)
  assert.equal(existsSync(lockOf(desk)), false)
  assert.deepEqual(records(desk), [])
})
