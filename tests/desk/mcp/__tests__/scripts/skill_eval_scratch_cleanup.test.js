import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { once } from "node:events"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const scratchPath = require.resolve("../../../../../scripts/skill-evals-scratch.cjs")
const runnerPath = require.resolve("../../../../../scripts/skill-evals-run.cjs")
const { markScratch, removeAbandoned, suiteScratch } = require(scratchPath)
const { stopAbandoned } = require(runnerPath)

test("only complete records of confirmed-dead runners are removed", { skip: process.platform === "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-check-"))
  try {
    const make = (name, record) => {
      const directory = fs.mkdtempSync(path.join(root, `skill-eval-${name}-`))
      if (record !== undefined) fs.writeFileSync(path.join(directory, ".skill-eval-runner.json"), record)
      return directory
    }
    const start = process.platform === "darwin" ? "darwin:2026-01-01T00:00:00.000Z" : "linux:00000000-0000-0000-0000-000000000001:123"
    const later = process.platform === "darwin" ? "darwin:2026-01-01T00:00:01.000Z" : "linux:00000000-0000-0000-0000-000000000001:456"
    const record = (pid, started = start, isolated = false) => JSON.stringify({ pid, start: started, isolated })
    const absent = make("absent", record(101))
    const reused = make("reused", record(102))
    const isolated = make("isolated", record(101, start, true))
    const live = make("live", record(103))
    const unknown = make("unknown", record(104))
    const denied = make("denied", record(105))
    const otherForm = make("other-form", record(106))
    const broken = make("broken", "{")
    const invalid = make("invalid", record(101, "unreadable"))
    const unmarked = make("unmarked")
    const markedByFolder = make("marked-by-folder")
    fs.mkdirSync(path.join(markedByFolder, ".skill-eval-runner.json"))
    const retained = make("retained", record(101))
    const keep = path.join(retained, "results")
    fs.mkdirSync(keep)
    const emptied = path.join(root, "skill-eval-emptied.removing")
    fs.mkdirSync(emptied)
    const used = path.join(root, "skill-eval-used.removing")
    fs.mkdirSync(path.join(used, "case"), { recursive: true })
    const own = make("own")
    markScratch(own, false)
    const stopped = []
    const removedIsolated = []
    await removeAbandoned(root, {
      keep,
      stop: async (directory, isIsolated) => {
        stopped.push([directory, isIsolated])
        await stopAbandoned(directory, false)
      },
      removeIsolated: directory => {
        assert.ok(stopped.some(([stoppedDirectory, isIsolated]) => stoppedDirectory === directory && isIsolated))
        removedIsolated.push(directory)
        removeTreeSync(directory)
      },
      kill: pid => {
        if (pid === 101) throw Object.assign(new Error("gone"), { code: "ESRCH" })
        if (pid === 105) throw Object.assign(new Error("denied"), { code: "EPERM" })
      },
      startOf: pid => ({ 102: later, 103: start, 104: null, 106: process.platform === "darwin" ? "linux:00000000-0000-0000-0000-000000000001:123" : "darwin:2026-01-01T00:00:00.000Z", [process.pid]: JSON.parse(fs.readFileSync(path.join(own, ".skill-eval-runner.json"))).start })[pid],
    })
    assert.deepEqual(new Set(stopped.map(([directory]) => directory)), new Set([absent, reused, isolated]))
    assert.deepEqual(removedIsolated, [isolated])
    for (const directory of [absent, reused, isolated, emptied]) assert.equal(fs.existsSync(directory), false)
    for (const directory of [live, unknown, denied, otherForm, broken, invalid, unmarked, markedByFolder, retained, used, own]) assert.equal(fs.existsSync(directory), true)
  } finally {
    removeTreeSync(root)
  }
})

test("a runner that can't say when it started leaves no marker", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-mark-"))
  t.after(() => removeTreeSync(directory))
  const platform = Object.getOwnPropertyDescriptor(process, "platform")
  Object.defineProperty(process, "platform", { ...platform, value: "unsupported" })
  try {
    markScratch(directory, false)
  } finally {
    Object.defineProperty(process, "platform", platform)
  }
  assert.deepEqual(fs.readdirSync(directory), [])
})

test("a record that can't be published leaves nothing half-written", { skip: process.platform === "win32" }, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-mark-"))
  t.after(() => removeTreeSync(directory))
  fs.mkdirSync(path.join(directory, ".skill-eval-runner.json"))
  assert.throws(() => markScratch(directory, false), { syscall: "rename" })
  assert.deepEqual(fs.readdirSync(directory), [".skill-eval-runner.json"])
})

test("cleanup leaves a folder replaced while its processes stopped, and passes on a real fault", { skip: process.platform === "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-swap-"))
  try {
    const directory = path.join(root, "skill-eval-swap")
    fs.mkdirSync(directory)
    markScratch(directory, false)
    const gone = () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }) }
    await assert.rejects(removeAbandoned(root, { kill: gone, stop: async () => { throw new Error("stop is broken") } }), /stop is broken/u)
    await removeAbandoned(root, {
      kill: gone,
      stop: async () => {
        fs.renameSync(directory, path.join(root, "moved"))
        fs.mkdirSync(directory)
      },
    })
    assert.equal(fs.existsSync(directory), true)
    await removeAbandoned(path.join(root, "missing"))
  } finally {
    removeTreeSync(root)
  }
})

test("a later start removes a killed run while a concurrent run stays", { skip: process.platform === "win32", timeout: 120000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-runs-"))
  const children = []
  const program = `
    const fs = require("node:fs"), path = require("node:path")
    const { markScratch, removeAbandoned } = require(${JSON.stringify(scratchPath)})
    const { stopAbandoned } = require(${JSON.stringify(runnerPath)})
    ;(async () => {
      const root = process.argv[1]
      await removeAbandoned(root, { stop: stopAbandoned, removeIsolated: () => {} })
      const dir = fs.mkdtempSync(path.join(root, "skill-eval-"))
      markScratch(dir, false)
      process.send(dir)
      setInterval(() => {}, 1000)
    })().catch(error => { console.error(error); process.exit(1) })
  `
  const start = async () => {
    const child = spawn(process.execPath, ["-e", program, root], { stdio: ["ignore", "ignore", "inherit", "ipc"] })
    children.push(child)
    const [directory] = await once(child, "message")
    return { child, directory }
  }
  try {
    const first = await start()
    const second = await start()
    const reader = spawn(process.execPath, ["-e", "process.send('ready'); setInterval(() => {}, 1000)", first.directory], { stdio: ["ignore", "ignore", "ignore", "ipc"] })
    children.push(reader)
    await once(reader, "message")
    const readerExit = once(reader, "exit")
    first.child.kill("SIGKILL")
    await once(first.child, "exit")
    const third = await start()
    assert.equal(fs.existsSync(first.directory), false)
    assert.equal(fs.existsSync(second.directory), true)
    assert.equal(fs.existsSync(third.directory), true)
    await readerExit
    const simultaneous = await Promise.all([start(), start(), start()])
    for (const { directory } of [second, third, ...simultaneous]) assert.equal(fs.existsSync(directory), true)
  } finally {
    await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(child => {
      const exit = once(child, "exit")
      child.kill("SIGKILL")
      return exit
    }))
    removeTreeSync(root)
  }
})

// The harness's own tests (scripts/test-skill-evals.cjs) keep their folders in one marked scratch folder, never in the checkout.
const repository = path.resolve(path.dirname(scratchPath), "..")
const testScratchPath = path.join(repository, "scripts", "test-skill-evals-scratch.cjs")
const families = [".skill-evals-test-", ".plugins-root-main-", ".plugins-root-second-", ".validate-wiring-", ".prevalidate-", ".harness-dirs-"]

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
const untracked = checkout => git(checkout, "status", "--porcelain").split("\n").filter(line => line.startsWith("??"))
const exited = child => child.exitCode !== null || child.signalCode !== null

async function killGroups(children) {
  for (const child of children) {
    const exit = exited(child) ? null : once(child, "exit")
    try { process.kill(-child.pid, "SIGKILL") } catch (error) { if (error.code !== "ESRCH" && error.code !== "EPERM") throw error }
    await exit
  }
}

test("every folder family stays out of the checkout and goes on a normal exit, and a stopped run's go at the next start", { skip: process.platform === "win32", timeout: 120000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-families-"))
  const checkout = path.join(base, "checkout")
  const temp = path.join(base, "temp")
  const children = []
  const program = `
    const { openScratch } = require(${JSON.stringify(testScratchPath)})
    const fs = require("node:fs"), path = require("node:path")
    const [checkout, mode, ...families] = process.argv.slice(1)
    const scratch = openScratch(checkout)
    for (const family of families) fs.writeFileSync(path.join(scratch.make(family), "file.txt"), "x")
    const refused = families.map(family => { try { fs.mkdtempSync(path.join(checkout, family)); return null } catch (error) { return error.message } })
    const made = fs.readdirSync(scratch.directory)
    if (mode === "finish") scratch.remove()
    process.send({ directory: scratch.directory, made, refused })
    if (mode === "finish") process.disconnect()
    else setInterval(() => {}, 1000)
  `
  const start = async mode => {
    const child = spawn(process.execPath, ["-e", program, checkout, mode, ...families], { detached: true, stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, TMPDIR: temp } })
    children.push(child)
    const exit = once(child, "exit")
    const [message] = await Promise.race([once(child, "message"), exit.then(([code]) => assert.fail(`the fixture run ended early with ${code}`))])
    return { child, exit, ...message }
  }
  try {
    fs.mkdirSync(checkout)
    fs.mkdirSync(temp)
    git(checkout, "init", "-q")
    const finished = await start("finish")
    assert.deepEqual((await finished.exit)[0], 0)
    for (const family of families) assert.ok(finished.made.some(name => name.startsWith(family)), family)
    for (const message of finished.refused) assert.match(message ?? "nothing refused it", /would be made inside the checkout.*scratch\.make/u)
    assert.deepEqual(fs.readdirSync(temp), [])
    assert.deepEqual(untracked(checkout), [])

    const unrelated = path.join(temp, "skill-eval-tests-notes")
    fs.mkdirSync(unrelated)
    const live = await start("hold")
    for (const signal of ["SIGKILL", "SIGTERM", "SIGINT"]) {
      const stopped = await start("hold")
      stopped.child.kill(signal)
      await stopped.exit
      assert.deepEqual(untracked(checkout), [], signal)
      assert.equal(fs.existsSync(stopped.directory), true, "the stopped run left its scratch for the next one")
      await (await start("finish")).exit
      assert.equal(fs.existsSync(stopped.directory), false, signal)
      const kept = fs.readdirSync(live.directory)
      for (const family of families) assert.ok(kept.some(name => name.startsWith(family)), `a run still going keeps ${family}`)
      assert.equal(fs.existsSync(unrelated), true)
    }
  } finally {
    await killGroups(children)
    removeTreeSync(base)
  }
})

test("a stopped run's own temp folders go at the next start, and a finished run leaves none", { skip: process.platform === "win32", timeout: 120000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-process-"))
  const checkout = path.join(base, "checkout")
  const temp = path.join(base, "temp")
  const children = []
  // The git settings every run makes, and the sockets and filter an isolated run makes on Linux.
  const program = `
    const fs = require("node:fs"), path = require("node:path")
    const [mode, repo] = process.argv.slice(1)
    fs.mkdirSync(repo)
    require(${JSON.stringify(runnerPath)}).commitBaseline(repo)
    require(${JSON.stringify(path.join(repository, "scripts", "skill-evals-walls-linux.cjs"))}).modelSocketPath()
    process.send(fs.readdirSync(process.env.TMPDIR))
    if (mode === "finish") process.disconnect()
    else setInterval(() => {}, 1000)
  `
  const start = async (mode, name) => {
    const child = spawn(process.execPath, ["-e", program, mode, path.join(base, name)], { detached: true, stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, TMPDIR: temp } })
    children.push(child)
    const exit = once(child, "exit")
    const [made] = await Promise.race([once(child, "message"), exit.then(([code]) => assert.fail(`the fixture run ended early with ${code}`))])
    return { child, exit, made }
  }
  const kinds = names => names.map(name => name.replace(/-[^-]+$/u, "")).sort()
  const both = ["skill-eval-gitconfig", "skill-eval-walls"]
  try {
    fs.mkdirSync(checkout)
    fs.mkdirSync(temp)
    const finished = await start("finish", "finished")
    assert.deepEqual(kinds(finished.made), both)
    assert.deepEqual((await finished.exit)[0], 0)
    assert.deepEqual(fs.readdirSync(temp), [])

    const live = await start("hold", "live")
    const stopped = await start("hold", "stopped")
    stopped.child.kill("SIGKILL")
    await stopped.exit
    assert.deepEqual(kinds(fs.readdirSync(temp)), [...both, ...both].sort())
    const next = openAndFinish(checkout, temp)
    assert.equal(next.status, 0, next.stderr)
    assert.deepEqual(fs.readdirSync(temp).sort(), live.made.sort())
  } finally {
    await killGroups(children)
    removeTreeSync(base)
  }
})

const deadStart = process.platform === "darwin" ? "darwin:2020-01-01T00:00:00.000Z" : "linux:00000000-0000-0000-0000-000000000001:1"
function deadScratch(root, name, isolated) {
  const directory = path.join(root, `skill-eval-${name}`)
  fs.mkdirSync(path.join(directory, "case"), { recursive: true })
  fs.writeFileSync(path.join(directory, "case", "file.txt"), "x")
  // This process's pid with another start: the run that wrote it is gone.
  fs.writeFileSync(path.join(directory, ".skill-eval-runner.json"), JSON.stringify({ pid: process.pid, start: deadStart, isolated }))
  return directory
}
const openAndFinish = (checkout, temp) => spawnSync(process.execPath, ["-e", `require(${JSON.stringify(testScratchPath)}).openScratch(process.argv[1]).remove()`, checkout], { encoding: "utf8", env: { ...process.env, TMPDIR: temp } })

test("a start clears dead isolated and ordinary scratch and leaves the rest", { skip: process.platform === "win32", timeout: 120000 }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-kinds-"))
  try {
    const checkout = path.join(base, "checkout")
    const temp = path.join(base, "temp")
    fs.mkdirSync(checkout)
    fs.mkdirSync(temp)
    deadScratch(temp, "isolated", true)
    deadScratch(temp, "ordinary", false)
    fs.mkdirSync(path.join(temp, "skill-eval-emptied.removing"))
    const live = path.join(temp, "skill-eval-live")
    fs.mkdirSync(live)
    markScratch(live, true)
    for (const name of ["skill-eval-unmarked", "skill-eval-used.removing", "other.removing"]) fs.mkdirSync(path.join(temp, name))
    fs.writeFileSync(path.join(temp, "skill-eval-used.removing", "file.txt"), "x")
    const run = openAndFinish(checkout, temp)
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(fs.readdirSync(temp).sort(), ["other.removing", "skill-eval-live", "skill-eval-unmarked", "skill-eval-used.removing"])
  } finally {
    removeTreeSync(base)
  }
})

test("a removal killed after any one deletion is finished by the next run", { skip: process.platform === "win32", timeout: 300000 }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-halfway-"))
  // Deletes a tree one entry at a time, in name order, and kills the process after the entry it was told to stop at.
  const program = `
    const fs = require("node:fs"), path = require("node:path")
    const [mode, last, temp, checkout] = process.argv.slice(1)
    let done = 0
    const step = name => { const real = fs[name]; fs[name] = (...args) => { real(...args); if (armed && ++done === Number(last)) { process.kill(process.pid, "SIGKILL"); for (;;); } } }
    let armed = false
    for (const name of ["renameSync", "unlinkSync", "rmdirSync"]) step(name)
    fs.rmSync = target => {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false })
      if (stat === undefined) return
      if (!stat.isDirectory()) return fs.unlinkSync(target)
      for (const name of fs.readdirSync(target).sort()) fs.rmSync(path.join(target, name))
      fs.rmdirSync(target)
    }
    if (mode === "own") {
      const scratch = require(${JSON.stringify(testScratchPath)}).openScratch(checkout)
      fs.writeFileSync(path.join(scratch.make("case-"), "file.txt"), "x")
      armed = true
      scratch.remove()
    } else {
      const { removeShared } = require(${JSON.stringify(path.join(repository, "scripts", "skill-evals-isolation.cjs"))})
      armed = true
      require(${JSON.stringify(scratchPath)}).removeAbandoned(temp, { stop: async () => {}, removeIsolated: removeShared })
    }
  `
  const checkout = path.join(base, "checkout")
  try {
    fs.mkdirSync(checkout)
    for (const mode of ["own", "ordinary", "isolated"]) {
      let killed = 0
      for (let last = 1; ; last += 1) {
        const temp = path.join(base, `${mode}-${last}`)
        fs.mkdirSync(temp)
        if (mode !== "own") deadScratch(temp, mode, mode === "isolated")
        const run = spawnSync(process.execPath, ["-e", program, mode, String(last), temp, checkout], { encoding: "utf8", env: { ...process.env, TMPDIR: temp } })
        if (run.signal === null) {
          assert.equal(run.status, 0, run.stderr)
          assert.deepEqual(fs.readdirSync(temp), [], `${mode}: a removal that isn't stopped leaves nothing`)
          break
        }
        assert.equal(run.signal, "SIGKILL")
        killed += 1
        const next = openAndFinish(checkout, temp)
        assert.equal(next.status, 0, next.stderr)
        assert.deepEqual(fs.readdirSync(temp), [], `${mode}: stopped after deletion ${last}`)
      }
      assert.ok(killed > 2, `${mode}: the removal was stopped partway`)
    }
  } finally {
    removeTreeSync(base)
  }
})

test("a normal finish that can't remove its scratch fails and names it", { skip: process.platform === "win32" || process.getuid() === 0, timeout: 60000 }, () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scratch-stuck-")))
  const checkout = path.join(base, "checkout")
  const temp = path.join(base, "temp")
  let stuck
  try {
    fs.mkdirSync(checkout)
    fs.mkdirSync(temp)
    const run = spawnSync(process.execPath, ["-e", `
      const fs = require("node:fs"), path = require("node:path")
      const scratch = require(${JSON.stringify(testScratchPath)}).openScratch(process.argv[1])
      const held = scratch.make("held-")
      fs.writeFileSync(path.join(held, "file.txt"), "x")
      fs.chmodSync(held, 0o500)
      console.log(held)
      scratch.remove()
    `, checkout], { encoding: "utf8", env: { ...process.env, TMPDIR: temp } })
    stuck = run.stdout.trim()
    assert.equal(run.status, 1)
    assert.ok(run.stderr.includes(path.dirname(stuck)), run.stderr)
    assert.ok(fs.existsSync(path.join(path.dirname(stuck), ".skill-eval-runner.json")), "a later run can still recognise it")
  } finally {
    if (stuck) fs.chmodSync(stuck, 0o700)
    removeTreeSync(base)
  }
})

test("a removal refused after its record has gone is tried again", { skip: process.platform === "win32" }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-refused-"))
  t.after(() => removeTreeSync(root))
  const directory = deadScratch(root, "refused", false)
  const { rmdirSync } = fs
  let left = null
  // Node 22's rmSync calls fs.rmdirSync too, so refuse only the folder the record has left.
  t.mock.method(fs, "rmdirSync", (target, ...rest) => {
    if (left === null && String(target) === `${directory}.removing`) {
      left = fs.readdirSync(target)
      throw Object.assign(new Error("busy"), { code: "EBUSY", syscall: "rmdir" })
    }
    return rmdirSync(target, ...rest)
  })
  suiteScratch(directory).removeSuite()
  assert.deepEqual(left, [])
  assert.deepEqual(fs.readdirSync(root), [])
})

test("the real harness tests, killed partway in a disposable checkout, leave nothing untracked and are cleared by the next run", { skip: process.platform === "win32", timeout: 300000 }, async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scratch-harness-")))
  const checkout = path.join(base, "checkout")
  const temp = path.join(base, "temp")
  const children = []
  // Another run may rename a scratch folder to `.removing` and delete it between the two reads, so a folder that is gone holds no fixture.
  const entries = directory => {
    try { return fs.readdirSync(directory) } catch (error) { if (error.code === "ENOENT") return []; throw error }
  }
  const scratchWithFixture = known => fs.readdirSync(temp).map(name => path.join(temp, name))
    .find(directory => !known.includes(directory) && path.basename(directory).startsWith("skill-eval-tests-") && !directory.endsWith(".removing") && entries(directory).some(name => name.startsWith(families[0])))
  const start = async (known = []) => {
    const child = spawn(process.execPath, ["scripts/test-skill-evals.cjs"], { cwd: checkout, detached: true, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, TMPDIR: temp } })
    children.push(child)
    for (;;) {
      const inCheckout = fs.readdirSync(checkout).some(name => name.startsWith(families[0]))
      const directory = scratchWithFixture(known)
      if (inCheckout || directory !== undefined) return { child, directory }
      assert.equal(exited(child), false, "the harness tests ended before making a folder")
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  try {
    fs.mkdirSync(temp)
    git(base, "clone", "-q", "--shared", repository, checkout)
    // A draft waiting for evaluation must reach the harness tests too.
    removeTreeSync(path.join(checkout, "evals", "receipts"))
    for (const name of ["test-skill-evals.cjs", "test-skill-evals-scratch.cjs", "skill-evals-scratch.cjs", "skill-evals-isolation.cjs"]) fs.copyFileSync(path.join(repository, "scripts", name), path.join(checkout, "scripts", name))
    git(checkout, "add", "-A")
    const first = await start()
    const exit = once(first.child, "exit")
    first.child.kill("SIGKILL")
    await exit
    assert.deepEqual(untracked(checkout), [])
    const second = await start([first.directory])
    assert.equal(fs.existsSync(first.directory), false, "the next run removed what the killed one left")
    const third = await start([second.directory])
    assert.equal(fs.existsSync(second.directory), true, "a run still going keeps its folder")
    assert.equal(exited(second.child), false)
    assert.notEqual(third.directory, second.directory)
    assert.deepEqual(untracked(checkout), [])
  } finally {
    await killGroups(children)
    removeTreeSync(base)
  }
})
