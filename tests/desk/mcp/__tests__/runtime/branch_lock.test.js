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
import { clearBranchLock, runningSystem, withBranchLock } from "../../../../../plugins/desk/mcp/src/util/branch-lock.js"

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
async function holdLock(desk, installed) {
  const child = spawn(...node(`
    import { withBranchLock } from ${source("util/branch-lock.js")}
    withBranchLock({ commonDir: ${JSON.stringify(path.join(desk, ".git"))}, file: ${JSON.stringify(branch(desk))}, commit: ${JSON.stringify(installed ?? head(desk))} }, install => {
      ${installed === undefined ? "" : "install()"}
      process.stdout.write("held")
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000)
    })
  `), { stdio: ["ignore", "pipe", "inherit"], windowsHide: true })
  const exited = once(child, "exit")
  await Promise.race([once(child.stdout, "data"), exited.then(([code, signal]) => {
    throw new Error(`Branch-lock fixture exited before holding the lock (${code ?? signal})`)
  })])
  return async () => {
    child.kill("SIGKILL")
    await exited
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
  assert.match(refused.commit.reason, /Desk process (\d+) took it, and a process with that number is still running, so wait .*look up the command process \1 was started with:/u)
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
  assert.match(reason, /move that file out of the \.git folder and save again/u)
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
  ["taken on another system", desk => {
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
  for (const setting of ["core.sharedRepository=group", "core.logAllRefUpdates=false", "hook.check.event=reference-transaction"]) {
    const [key, value] = setting.split("=")
    git(desk, ["config", key, value])
    left()
    git(desk, ["config", "--unset-all", key])
  }
  // Where Git's system-wide settings live differs by machine, so only Git can say what is in them.
  const system = path.join(desk, ".git", "system-settings")
  writeFileSync(system, "[core]\n\tsharedRepository = group\n")
  assert.equal(fastGitAnswer(desk, ["update-ref", "-m", "one", "refs/heads/main", to, from], undefined, { ...process.env, GIT_CONFIG_NOSYSTEM: "0", GIT_CONFIG_SYSTEM: system }), null)
  assert.equal(fastGitAnswer(desk, ["update-ref", "-m", "not trusted", "refs/heads/main", to, from], undefined, { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" }), null)
  assert.equal(move(desk, "1".repeat(40), from), null)
  assert.equal(move(desk, git(desk, ["rev-parse", "HEAD^{tree}"]).trim(), from), null)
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

for (const viaGit of [false, true]) test(`#4088: a Desk killed just after the branch moved leaves nothing that outlasts the next saves${viaGit ? " when Git moves the branch" : ""}`, async () => {
  const desk = await fresh()
  const to = spare(desk)
  const killed = spawnSync(...node(`
    import { withBranchLock } from ${source("util/branch-lock.js")}
    withBranchLock({ commonDir: ${JSON.stringify(path.join(desk, ".git"))}, file: ${JSON.stringify(branch(desk))}, commit: ${JSON.stringify(to)} }, (install) => {
      install()
      process.kill(process.pid, "SIGKILL")
    })
  `), { timeout: 60_000, windowsHide: true })
  assert.ifError(killed.error)
  assert.notEqual(killed.status, 0)
  assert.equal(head(desk), to)
  assert.equal(existsSync(lockOf(desk)), false)
  assert.match(records(desk).join("\n"), new RegExp(`^${killed.pid}-[0-9a-f]{16}-${to}-[0-9a-f-]{36}$`, "u"))
  const peer = path.join(desk, "peer.md")
  writeFileSync(peer, "peer staged\n")
  git(desk, ["add", "peer.md"])
  writeFileSync(peer, "peer working\n")
  if (viaGit) git(desk, ["config", "core.logAllRefUpdates", "false"])
  for (const name of ["one.md", "two.md"]) {
    const before = head(desk)
    const saved = await saveTo(desk, name)
    assert.equal(saved.status, "committed", JSON.stringify(saved))
    assert.equal(git(desk, ["rev-parse", "HEAD^"]).trim(), before)
    assert.equal(git(desk, ["show", `HEAD:${name}`]), `${name}\n`)
    assert.equal(git(desk, ["show", ":peer.md"]), "peer staged\n")
    assert.equal(readFileSync(peer, "utf8"), "peer working\n")
    assert.deepEqual(records(desk), [])
  }
})

test("#4088: a published branch's record is kept while its owner is still running", async () => {
  const desk = await fresh()
  const to = spare(desk)
  const kill = await holdLock(desk, to)
  try {
    assert.equal(head(desk), to)
    const before = records(desk)
    assert.equal(before.length, 1)
    clearBranchLock(path.join(desk, ".git"), branch(desk))
    assert.deepEqual(records(desk), before)
  } finally {
    await kill()
  }
  clearBranchLock(path.join(desk, ".git"), branch(desk))
  assert.deepEqual(records(desk), [])
  assert.equal(head(desk), to)
})

test("#4088: a peer that acquires the lock just before dying leaves a recoverable record", async (t) => {
  const desk = await fresh()
  await (await holdLock(desk))()
  const common = path.join(desk, ".git")
  const [record] = records(desk)
  const lock = lockOf(desk)
  unlinkSync(lock)
  const kill = process.kill
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === Number(record.split("-")[0]) && signal === 0 && !existsSync(lock)) {
      fsModule.linkSync(path.join(common, "desk-branch-locks", record), lock)
    }
    return kill(pid, signal)
  })
  try {
    clearBranchLock(common, branch(desk))
  } finally {
    t.mock.restoreAll()
  }
  assert.deepEqual(records(desk), [record])
  assert.equal(existsSync(lock), true)
  clearBranchLock(common, branch(desk))
  assert.equal(existsSync(lock), false)
  assert.deepEqual(records(desk), [])
})

test("#4088: a dead owner's record that is still the branch goes only while it names the commit it installed", async () => {
  const desk = await fresh()
  const [from, to] = [head(desk), spare(desk)]
  await (await holdLock(desk, to))()
  const common = path.join(desk, ".git")
  const [record] = records(desk)
  // The record and the branch are one file, so rewriting the branch in place rewrites the record too.
  writeFileSync(branch(desk), `${from}\n`)
  clearBranchLock(common, branch(desk))
  assert.deepEqual(records(desk), [record])
  assert.equal(head(desk), from)
  writeFileSync(branch(desk), `${to}\n`)
  clearBranchLock(common, branch(desk))
  assert.deepEqual(records(desk), [])
  assert.equal(head(desk), to)
})

test("#4088: a record another process clears while its owner is checked stops nothing", async (t) => {
  const desk = await fresh()
  const to = spare(desk)
  await (await holdLock(desk, to))()
  const common = path.join(desk, ".git")
  const [record] = records(desk)
  const kill = process.kill
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === Number(record.split("-")[0]) && signal === 0) unlinkSync(path.join(common, "desk-branch-locks", record))
    return kill(pid, signal)
  })
  try {
    clearBranchLock(common, branch(desk))
  } finally {
    t.mock.restoreAll()
  }
  assert.deepEqual(records(desk), [])
  assert.equal(head(desk), to)
})

test("#4088: a move that fails gives the lock back", async () => {
  const desk = await fresh()
  const failing = () => withBranchLock({ commonDir: path.join(desk, ".git"), file: branch(desk), commit: head(desk) }, () => { throw new Error("stopped") })
  assert.throws(failing, /stopped/u)
  assert.equal(existsSync(lockOf(desk)), false)
  assert.deepEqual(records(desk), [])
})

test("#4088: a lock somebody put in the place of Desk's is neither installed nor removed", async () => {
  const desk = await fresh()
  const before = head(desk)
  assert.throws(() => withBranchLock({ commonDir: path.join(desk, ".git"), file: branch(desk), commit: before }, (install) => {
    fsModule.renameSync(lockOf(desk), `${lockOf(desk)}-aside`)
    writeFileSync(lockOf(desk), "")
    install()
  }), /was replaced/u)
  assert.equal(readFileSync(lockOf(desk), "utf8"), "")
  assert.equal(head(desk), before)
})

// Runs `act` with one of Node's file calls replaced.
function withCall(t, name, make, act) {
  const real = fsModule[name]
  t.mock.method(fsModule, name, make(real))
  syncBuiltinESMExports()
  try {
    return act()
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
}
const refuse = () => { throw Object.assign(new Error("refused"), { code: "EIO" }) }

test("#4088: on a disk that gives each name of a file its own ID, Desk leaves the lock to Git", async (t) => {
  const desk = await fresh()
  const [from, to] = [head(desk), spare(desk)]
  let id = 0n
  const answer = withCall(t, "lstatSync", (real) => (file, options) => {
    const found = real(file, options)
    if (found && options?.bigint) Object.defineProperty(found, "ino", { value: ++id })
    return found
  }, () => move(desk, to, from))
  assert.equal(answer, null)
  assert.equal(existsSync(lockOf(desk)), false)
  assert.deepEqual(records(desk), [])
})

test("#4088: a move the disk refuses is reported once, so Git doesn't make and log it again", async (t) => {
  const desk = await fresh()
  const [from, to] = [head(desk), spare(desk)]
  const refused = withCall(t, "renameSync", (real) => (a, b) => (b === branch(desk) ? refuse() : real(a, b)), () => move(desk, to, from))
  assert.equal(refused.status, 128)
  assert.match(refused.stderr, /cannot lock ref .*refused/u)
  assert.equal(head(desk), from)
  assert.equal(existsSync(lockOf(desk)), false)
})

test("#4088: a lock this same Desk could not remove is cleared by its next move", async (t) => {
  const desk = await fresh()
  const [from, to] = [head(desk), spare(desk)]
  const gone = { commonDir: path.join(desk, ".git"), file: branch(desk), commit: from }
  withCall(t, "rmSync", (real) => (file, options) => (file === lockOf(desk) ? refuse() : real(file, options)), () => withBranchLock(gone, () => {}))
  assert.equal(existsSync(lockOf(desk)), true)
  assert.equal(move(desk, to, from).status, 0)
  assert.equal(head(desk), to)
  assert.deepEqual(records(desk), [])
})

test("#4088: a lock another writer takes while a dead Desk's is being cleared is kept", async (t) => {
  const desk = await fresh()
  await (await holdLock(desk))()
  const [from, to] = [head(desk), spare(desk)]
  const [dead] = records(desk)
  const answer = withCall(t, "renameSync", (real) => (a, b) => {
    real(a, b)
    if (path.basename(String(a)) !== dead) return
    unlinkSync(lockOf(desk))
    writeFileSync(lockOf(desk), "another writer\n")
  }, () => move(desk, to, from))
  assert.equal(answer, null)
  assert.equal(readFileSync(lockOf(desk), "utf8"), "another writer\n")
  assert.equal(head(desk), from)
})

for (const race of ["write after takeover", "replacement while reading ownership", "replacement during unlink retry"]) test(`#4088: a ${race} leaves the peer lock intact`, async (t) => {
  const desk = await fresh()
  await (await holdLock(desk))()
  const [dead] = records(desk)
  const [from, to] = [head(desk), spare(desk)]
  const lock = lockOf(desk)
  const replace = () => {
    unlinkSync(lock)
    writeFileSync(lock, "peer lock\n")
  }
  const attempt = () => move(desk, to, from)
  let answer
  if (race === "replacement during unlink retry") {
    answer = withCall(t, "rmSync", (real) => (file, options) => {
      if (file !== lock) return real(file, options)
      replace()
      throw Object.assign(new Error("busy"), { code: "EBUSY" })
    }, attempt)
  } else if (race === "replacement while reading ownership") {
    const folder = path.join(desk, ".git", "desk-branch-locks")
    answer = withCall(t, "readFileSync", (real) => (file, options) => {
      const text = real(file, options)
      if (typeof file === "string" && path.dirname(file) === folder && path.basename(file) !== dead) replace()
      return text
    }, attempt)
  } else {
    answer = withCall(t, "renameSync", (real) => (from, to) => {
      real(from, to)
      if (path.basename(String(from)) === dead) writeFileSync(lock, "peer lock\n")
    }, attempt)
  }
  assert.equal(answer, null)
  assert.equal(readFileSync(lock, "utf8"), "peer lock\n")
  assert.equal(head(desk), from)
})

test("#4088: a Desk killed while taking over a dead owner's lock leaves it recoverable", async () => {
  const desk = await fresh()
  await (await holdLock(desk))()
  const [dead] = records(desk)
  const interrupted = spawnSync(...node(`
    import fs from "node:fs"
    import { syncBuiltinESMExports } from "node:module"
    import { clearBranchLock } from ${source("util/branch-lock.js")}
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      rename(from, to)
      if (from.endsWith(${JSON.stringify(dead)})) process.kill(process.pid, "SIGKILL")
    }
    syncBuiltinESMExports()
    clearBranchLock(${JSON.stringify(path.join(desk, ".git"))}, ${JSON.stringify(branch(desk))})
  `), { timeout: 60_000, windowsHide: true })
  assert.ifError(interrupted.error)
  assert.notEqual(interrupted.status, 0)
  assert.equal(existsSync(lockOf(desk)), true)
  assert.match(records(desk).join("\n"), new RegExp(`^${interrupted.pid}-`, "u"))
  const saved = await saveTo(desk, "recovered.md")
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(existsSync(lockOf(desk)), false)
  assert.deepEqual(records(desk), [])
})

test("#4088: a file in the records folder that Desk didn't name is left there and stops nothing", async () => {
  const desk = await fresh()
  const [from, to] = [head(desk), spare(desk)]
  assert.equal(move(desk, to, from).status, 0)
  writeFileSync(path.join(desk, ".git", "desk-branch-locks", "note.txt"), "")
  assert.equal(move(desk, from, to).status, 0)
  assert.deepEqual(records(desk), ["note.txt"])
})

test("#4088: a Desk that can't tell which system it runs on takes no branch lock", async () => {
  const desk = await fresh()
  const run = spawnSync(...node(`
    import { withBranchLock } from ${source("util/branch-lock.js")}
    Object.defineProperty(process, "platform", { value: "aix" })
    const answer = withBranchLock({ commonDir: ${JSON.stringify(path.join(desk, ".git"))}, file: ${JSON.stringify(branch(desk))}, commit: ${JSON.stringify(head(desk))} }, () => "moved")
    process.stdout.write(String(answer))
  `), { encoding: "utf8", timeout: 60_000, windowsHide: true })
  assert.equal(run.stdout, "null", run.stderr)
  assert.equal(existsSync(path.join(desk, ".git", "desk-branch-locks")), false)
})

test("#4088: a branch switched while Desk prepared the move is left to Git", async (t) => {
  const desk = await fresh()
  const [from, to] = [head(desk), spare(desk)]
  const log = path.join(desk, ".git", "logs", "HEAD")
  const before = readFileSync(log, "utf8")
  const answer = withCall(t, "linkSync", (real) => (a, b) => {
    real(a, b)
    if (b === lockOf(desk)) writeFileSync(path.join(desk, ".git", "HEAD"), "ref: refs/heads/other\n")
  }, () => move(desk, to, from))
  assert.equal(answer, null)
  assert.equal(readFileSync(log, "utf8"), before)
  assert.equal(git(desk, ["rev-parse", "refs/heads/main"]).trim(), from)
})

test("#4088: a system is told apart by its boot, container or machine ID, and is unknown without one", () => {
  const linux = (boot, space) => runningSystem({ platform: "linux", read: () => `${boot}\n`, link: () => space })
  assert.match(linux("a", "pid:[1]"), /^[0-9a-f]{16}$/u)
  assert.equal(linux("a", "pid:[1]"), linux("a", "pid:[1]"))
  assert.notEqual(linux("a", "pid:[1]"), linux("b", "pid:[1]"))
  assert.notEqual(linux("a", "pid:[1]"), linux("a", "pid:[2]"))
  const asked = (platform, text) => runningSystem({ platform, run: () => text })
  assert.notEqual(asked("darwin", "A\n"), asked("darwin", "B\n"))
  assert.notEqual(asked("win32", "    MachineGuid    REG_SZ    a-1\r\n"), asked("win32", "    MachineGuid    REG_SZ    b-2\r\n"))
  for (const platform of ["darwin", "win32", "aix"]) assert.equal(asked(platform, ""), null)
  // The command that answers on another system isn't here to run.
  assert.equal(runningSystem({ platform: process.platform === "win32" ? "darwin" : "win32" }), null)
  assert.match(runningSystem(), /^[0-9a-f]{16}$/u)
})
