import { test, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs, { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { hostname } from "node:os"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { beginCardSave, interruptedCrewCards, recognizeCardCommit, recoverCardSave } from "../../../../../plugins/desk/mcp/src/util/card-save.js"
import { writeCaptureRecord } from "../../../../../plugins/desk/mcp/src/util/capture-record.js"
import { runFinishCommitCli } from "../../../../../plugins/desk/mcp/src/util/finish-commit.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { writeFileAtomic } from "../../../../../plugins/desk/mcp/src/util/fm.js"

const name = "t/s/task.md"
const before = "---\ntitle: Work\nstatus: drafting\n---\n\nInitial\n"
const text = `${before}Interrupted\n`
const stopped = { code: "task_update_interrupted_save_unresolved" }
const refused = { status: 1, stdout: "", stderr: "refused for test" }
const exited = spawnSync(process.execPath, ["-e", ""]).pid
const hostGit = Object.entries(process.env).filter(([key]) => /^GIT_/iu.test(key))
// Make Git itself answer so each fault reaches the intended read.
beforeEach(() => {
  for (const [key] of hostGit) delete process.env[key]
  process.env.GIT_REFERENCE_BACKEND = "files"
})
afterEach(() => {
  delete process.env.GIT_REFERENCE_BACKEND
  Object.assign(process.env, Object.fromEntries(hostGit))
})

async function fixture() {
  const root = realpathSync(await mkTempRoot("card-interruption-"))
  const file = join(root, name)
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim()
  mkdirSync(join(root, "t/s"), { recursive: true })
  writeFileSync(file, before)
  git("init", "-q", "-b", "main")
  git("config", "user.name", "Test")
  git("config", "user.email", "test@example.invalid")
  git("config", "core.autocrlf", "false")
  git("add", ".")
  git("commit", "-qm", "Initial")
  const home = join(root, ".git/desk-card-saves/pending-captures")
  const options = { deskRoot: root, file, text, message: "task_update: t/s", spawnGit: spawnSync, env: process.env }
  const begin = extra => beginCardSave({ ...options, ...extra })
  const recover = extra => recoverCardSave({ ...options, ...extra })
  function receipt() {
    const [entry] = fs.readdirSync(home).filter(n => n.endsWith(".json"))
    const path = join(home, entry)
    const record = JSON.parse(readFileSync(path))
    record.card.pid = exited
    return { record, store() { writeFileSync(path, JSON.stringify(record)) }, path }
  }
  return { root, file, git, begin, recover, receipt, options }
}

// Run real Git except at the one failed read or write.
function during(intercept) {
  const run = (cmd, args, opts) => intercept(args, opts) ?? spawnSync(cmd, args, opts)
  run.real = spawnSync
  return run
}

test("a card capture never claims a foreign, unreadable, ignored or changed path", async t => {
  const { root, file, git, begin } = await fixture()
  const other = join(root, "t/other.md")
  writeFileSync(join(root, ".git/info/exclude"), "other.md\n")
  assert.equal(begin({ file: other }), null)
  assert.equal(begin({ spawnGit: during(args => args.includes("ls-files") ? refused : null) }), null)
  assert.throws(() => begin({ original: "stale revision" }), stopped)
  assert.throws(() => begin({ spawnGit: during(args => args.includes("hash-object") ? refused : null) }), /refused for test/u)
  git("switch", "-q", "--detach")
  assert.equal(begin(), null)
  git("switch", "-q", "main")
  const save = begin()
  assert.equal(save.add(join(root, "../outside"), "outside"), false)
  assert.throws(() => begin(), stopped)
  const second = join(root, "t/second.md")
  const next = begin({ file: second })
  assert.throws(() => save.add(second, "another writer"), stopped)
  next.finish()
  const stat = fs.statSync
  t.mock.method(fs, "statSync", (at, ...args) => at === join(root, ".git/desk-card-saves") ? { dev: -1 } : stat(at, ...args))
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const separate = begin({ file: second })
  await writeFileAtomic(second, text, { create: true, save: separate })
  separate.finish()
  assert.equal(readFileSync(second, "utf8"), text)
  await assert.rejects(writeFileAtomic(second, "other", { create: true }), { code: "EEXIST" })
  assert.equal(readFileSync(second, "utf8"), text)
  save.finish()
  if (process.platform !== "win32") {
    fs.chmodSync(file, 0o755)
    assert.equal(begin(), null)
    fs.renameSync(file, other)
    fs.symlinkSync(other, file)
    assert.equal(begin(), null)
  }
})

test("two writers that reach replacement together cannot stage one another's change", async () => {
  const { root, file, begin, receipt, git } = await fixture()
  const save = begin()
  const { path, record } = receipt()
  writeCaptureRecord({ stateDir: join(root, ".git/desk-card-saves"), root, paths: [name], message: record.message, capture: record })
  assert.throws(() => save.beforeReplace(), stopped)
  rmSync(path)
  assert.equal(readFileSync(file, "utf8"), before)
  assert.equal(git("status", "--porcelain"), "")
})

test("a changed index or a lost staging operation never authorizes a fresh commit", async () => {
  const { root, file, git, begin } = await fixture()
  let save = begin()
  writeFileSync(file, text)
  writeFileSync(join(root, "t/track.md"), "peer")
  git("add", "t/track.md")
  assert.equal(save.add(join(root, "t/track.md"), "row"), false)
  git("add", name)
  git("update-index", "--cacheinfo", `100644,${git("rev-parse", ":t/track.md")},${name}`)
  assert.equal((await save.stage()).ok, false)
  assert.equal(save.commit().ok, false)
  assert.equal(git("show", `:${name}`), "peer")
  assert.equal(git("rev-list", "--count", "HEAD"), "1")
  save.finish()
  git("restore", "--staged", "--worktree", name)
  save = begin({ spawnGit: during(args => {
    if (args.includes("update-index")) throw new Error("staging interrupted")
  }) })
  writeFileSync(file, text)
  await assert.rejects(save.stage(), /staging interrupted/u)
  save.finish()
})

test("unverifiable saves stay on disk, including when Git fails midway through recovery", async () => {
  const { root, file, git, begin, receipt, recover, options } = await fixture()
  const policy = { policy_sha256: "one" }
  begin({ policy })
  const { record, store, path } = receipt()
  store()
  const tryWith = (spawnGit = spawnSync) => recover({ policy, spawnGit })
  await assert.rejects(recover(), /policy changed/u)
  const host = record.card.host
  record.card.host = `${host}-other`
  store()
  await assert.rejects(tryWith(), stopped)
  record.card.host = host
  store()
  recognizeCardCommit({ ...options, spawnGit: () => assert.fail("no real Git") })
  recognizeCardCommit(options)
  const snapshot = git("rev-parse", "HEAD")
  for (const fail of ["for-each-ref", "hash-object", "ls-files"]) {
    const broken = during(args => args.includes(fail) && !args.some(a => a.startsWith("--path=")) ? refused : null)
    await assert.rejects(tryWith(broken), stopped, fail)
    assert.equal(interruptedCrewCards({ root, spawnGit: broken, files: [] }), null)
  }
  writeFileSync(file, text)
  for (const fail of ["hash-object", "update-index", "commit-tree"]) {
    await assert.rejects(tryWith(during(args => args.includes(fail) ? refused : null)), stopped)
    assert.equal(git("rev-parse", "HEAD"), snapshot)
    assert.equal(readFileSync(file, "utf8"), text)
    assert.ok(fs.existsSync(path))
  }
  git("restore", "--staged", name)
  const race = during(args => {
    if (args.includes("--git-path") && args.at(-1) === "index") writeFileSync(file, "later")
  })
  await assert.rejects(tryWith(race), stopped)
  assert.equal(git("diff", "--cached", "--name-only"), "")
  assert.equal(readFileSync(file, "utf8"), "later")
  writeFileSync(file, text)
  git("add", name)
  const later = during(args => {
    if (args.includes("commit-tree")) writeFileSync(file, "during commit")
  })
  await assert.rejects(tryWith(later), stopped)
  assert.equal(git("rev-parse", "HEAD"), snapshot)
  writeFileSync(file, text)
  const changed = during((args, opts) => {
    if (args.includes("update-ref")) {
      const result = spawnSync("git", args, opts)
      writeFileSync(file, "after commit")
      return result
    }
  })
  await assert.rejects(tryWith(changed), stopped)
  const landed = git("rev-parse", "HEAD")
  await assert.rejects(tryWith(), stopped)
  assert.equal(git("rev-parse", "HEAD"), landed)
  assert.equal(readFileSync(file, "utf8"), "after commit")
  assert.equal(git("show", `HEAD:${name}`), text.trim())
})

test("a shared checkout must still descend from the recorded save and match the same destination", async () => {
  const { root, file, begin, git, receipt, recover, options } = await fixture()
  begin()
  const { record, store } = receipt()
  store()
  writeFileSync(file, text)
  git("branch", "original")
  git("remote", "add", "origin", join(root, ".git/other"))
  await assert.rejects(recover(), /destination changed/u)
  git("remote", "remove", "origin")
  git("commit", "--allow-empty", "-qm", "Unrelated")
  const old = record.before
  const originalText = record.card.files[0].content
  record.card.files[0].content = "corrupted"
  store()
  await assert.rejects(recover(), stopped)
  record.card.files[0].content = originalText
  record.before = "1".repeat(40)
  store()
  await assert.rejects(recover(), stopped)
  record.before = old
  store()
  git("add", name)
  git("commit", "-qm", "Another message")
  const policy = { policy_sha256: "one" }
  record.card.policy = policy.policy_sha256
  store()
  recognizeCardCommit(options)
  assert.equal((await recover({ policy })).commit, git("rev-parse", "HEAD"))
  assert.equal(git("status", "--porcelain"), "")
})

test("task and Crew recovery refuse live, missing and unreadable command custody", async t => {
  const { root, file, begin, receipt, recover, git } = await fixture()
  begin()
  writeFileSync(file, text)
  git("add", name)
  const { record, store } = receipt()
  const id = randomUUID()
  record.card.commands = [id]
  store()
  const command = join(root, ".git/desk-card-saves", `${id}.command.json`)
  const child = spawn(process.execPath, ["-e", 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], { detached: true, stdio: ["ignore", "pipe", "ignore"] })
  const ended = once(child, "exit")
  t.after(async () => { child.kill("SIGKILL"); await ended })
  await once(child.stdout, "data")
  const head = git("rev-parse", "HEAD")
  const index = git("ls-files", "-s")
  for (const bytes of [null, "", "{", JSON.stringify({ pending: true }), JSON.stringify({ pid: child.pid, host: hostname() })]) {
    if (bytes !== null) writeFileSync(command, bytes)
    await assert.rejects(recover(), stopped)
    assert.equal(interruptedCrewCards({ root, spawnGit: spawnSync, files: [name] }), null)
    assert.equal(git("rev-parse", "HEAD"), head)
    assert.equal(git("ls-files", "-s"), index)
    assert.equal(readFileSync(file, "utf8"), text)
  }
  delete record.card.commands
  store()
  await assert.rejects(recover(), stopped)
  assert.equal(interruptedCrewCards({ root, spawnGit: spawnSync, files: [name] }), null)
  record.card.commands = []
  store()
  assert.equal((await recover()).commit, git("rev-parse", "HEAD"))
})

test("recovery cancels an unregistered command before a delayed child can start Git", async () => {
  const { root, file, begin, receipt, recover, git } = await fixture()
  begin()
  writeFileSync(file, text)
  git("add", name)
  const { record, store } = receipt()
  const id = randomUUID()
  record.card.commands = [id]
  store()
  const command = join(root, ".git/desk-card-saves", `${id}.command.json`)
  writeFileSync(command, JSON.stringify({ pending: true, pid: exited, host: hostname() }))
  const answer = await recover()
  assert.equal(answer.commit, git("rev-parse", "HEAD"))
  // Recreate the cancelled decision to exercise a child that had not yet entered its module.
  writeFileSync(`${command}.owner`, JSON.stringify({ cancelled: true, host: hostname() }))
  const marker = join(root, ".git/delayed-command")
  const child = fileURLToPath(new URL("../../../../../plugins/desk/mcp/src/util/card-command-child.js", import.meta.url))
  const result = spawnSync(process.execPath, [child, command], {
    input: JSON.stringify({ command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`], options: { timeout: 1000 } }),
    encoding: "utf8", timeout: 10000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /cancelled before Git started/u)
  assert.equal(fs.existsSync(marker), false)
})

test("a refused follow-up still names the interrupted text, whether kept or committed", async () => {
  const { root, begin, receipt, file, git } = await fixture()
  const retry = () => task_update({ deskRoot: root, input: { track: "t", slug: "s", correct: [{ wrong: "not in the body", right: "not applied", checked: "fixture" }] }, schedulePush() {} })
  begin()
  receipt().store()
  await assert.rejects(retry(), error => {
    const ref = error.message.match(/Earlier save .*kept at (refs\/desk\/interrupted-cards\/[\da-f-]+)/u)?.[1]
    assert.ok(ref, error.message)
    assert.equal(git("show", ref), text.trim())
    return true
  })
  begin({ updateRow: true })
  writeFileSync(file, text)
  receipt().store()
  await assert.rejects(retry(), error => {
    const commit = error.message.match(/Earlier save .*committed as ([0-9a-f]+)/u)?.[1]
    assert.equal(commit, git("rev-parse", "HEAD"))
    assert.equal(git("show", `${commit}:${name}`), text.trim())
    return true
  })
})

test("a recovered creation keeps its original name when a different job takes the next free name", async () => {
  const { root, begin, receipt, git } = await fixture()
  const newCard = join(root, "t/job/task.md")
  mkdirSync(join(root, "t/job"))
  begin({ file: newCard, message: "task_create: t/job" })
  writeFileSync(newCard, text)
  receipt().store()
  const answer = await task_create({ deskRoot: root, input: { track: "t", slug: "job", title: "New work" }, schedulePush() {} })
  assert.notEqual(answer.path, "t/job/task.md")
  assert.equal(git("show", `${answer.recovered_save.commit}:t/job/task.md`), text.trim())
})

test("recovery checks the companion again and never replaces a peer's work", async t => {
  const { root, file, begin, recover, receipt, git } = await fixture()
  const companion = join(root, "t/place.json")
  const save = begin()
  writeFileSync(file, text)
  assert.ok(save.add(companion, "recorded"))
  receipt().store()
  const write = fs.promises.writeFile
  const race = t.mock.method(fs.promises, "writeFile", async (target, ...args) => {
    await write(target, ...args)
    if (target.startsWith(`${companion}.`)) writeFileSync(companion, "peer")
  })
  await assert.rejects(recover(), stopped)
  assert.equal(readFileSync(companion, "utf8"), "peer")
  assert.equal(git("diff", "--cached", "--name-only"), "")
  race.mock.restore()
  rmSync(companion)
  const answer = await recover()
  assert.equal(git("show", `${answer.commit}:t/place.json`), "recorded")
})

test("only one recovery can replace an interrupted save's companion", async t => {
  const { root, file, begin, recover, receipt, git } = await fixture()
  const companion = join(root, "t/place.json")
  const save = begin()
  writeFileSync(file, text)
  assert.ok(save.add(companion, "recorded"))
  receipt().store()
  let entered
  const paused = new Promise(resolve => { entered = resolve })
  let release
  const resume = new Promise(resolve => { release = resolve })
  const write = fs.promises.writeFile
  t.mock.method(fs.promises, "writeFile", async (target, ...args) => {
    await write(target, ...args)
    if (target.startsWith(`${companion}.`)) {
      entered()
      await resume
    }
  })
  const first = recover()
  await paused
  try {
    const head = git("rev-parse", "HEAD")
    const index = git("ls-files", "-s")
    await assert.rejects(recover(), /another recovery is running/u)
    assert.equal(git("rev-parse", "HEAD"), head)
    assert.equal(git("ls-files", "-s"), index)
    assert.equal(fs.existsSync(companion), false)
  } finally {
    release()
  }
  const answer = await first
  assert.equal(git("show", `${answer.commit}:t/place.json`), "recorded")
})

test("an existing staged row and a failed track write cannot enter the card commit", async t => {
  const { root, git } = await fixture()
  const track = join(root, "t/track.md")
  const first = "| Slug | State |\n|---|---|\n| s | drafting |\n"
  writeFileSync(track, first)
  git("add", "t/track.md")
  git("commit", "-qm", "Track")
  const update = status => task_update({ deskRoot: root, input: { track: "t", slug: "s", status }, schedulePush() {} })
  writeFileSync(track, `${first}Peer\n`)
  git("add", "t/track.md")
  assert.match((await update("processing")).track_row_note, /other edits/u)
  assert.equal(git("show", ":t/track.md"), `${first}Peer`)
  git("restore", "--staged", "--worktree", "t/track.md")
  const rename = fs.promises.rename
  const fault = t.mock.method(fs.promises, "rename", async (from, to) => {
    if (to === track) throw new Error("track unavailable")
    return rename(from, to)
  })
  const answer = await update("validating")
  assert.equal(answer.status, "updated")
  assert.match(answer.track_row_note, /track unavailable/u)
  assert.equal(git("show", "HEAD:t/track.md"), first.trim())
  fault.mock.restore()
  t.mock.method(fs.promises, "rename", async (from, to) => {
    if (to === track) {
      writeFileSync(track, "peer")
      throw new Error("track replaced")
    }
    return rename(from, to)
  })
  const changed = await update("processing")
  assert.equal(changed.status, "commit_failed")
  assert.equal(readFileSync(track, "utf8"), "peer")
  assert.equal(git("diff", "--cached", "--name-only"), "")
})

test("the manual finish route cannot use a pending card as proof while the writer lives", async () => {
  const { root, begin, receipt, git } = await fixture()
  const save = begin()
  const { record, path } = receipt()
  const env = { ...process.env, XDG_STATE_HOME: await mkTempRoot("private-captures-") }
  const id = writeCaptureRecord({ stateDir: resolveDeskStateDir({ env }), root, paths: [name], message: record.message, capture: record })
  let output = ""
  const code = await runFinishCommitCli(["--root", root, "--path", name, "--message", record.message, "--capture-id", id, "--commit"], { env, out: { write: s => { output += s } } })
  assert.equal(code, 4, output)
  assert.equal(git("status", "--porcelain"), "")
  fs.utimesSync(path, new Date(0), new Date(0))
  const other = begin({ file: join(root, "t/another.md") })
  assert.ok(fs.existsSync(path))
  other.finish()
  save.finish()
})

async function publicationDesk() {
  const f = await fixture()
  const origin = join(await mkTempRoot("card-publication-"), "origin.git")
  f.git("init", "-q", "--bare", "-b", "main", origin)
  f.git("remote", "add", "origin", origin)
  f.git("push", "-qu", "origin", "main")
  f.git("remote", "set-head", "origin", "main")
  f.git("switch", "-qc", "feature")
  return f
}

test("publication refuses a changed destination before and during a retry, then publishes just the saved card", async () => {
  const { root, begin, recover, receipt, file, git } = await publicationDesk()
  assert.throws(() => begin({ spawnGit: during(args => args.includes("get-url") ? refused : null) }), /destination/u)
  begin()
  writeFileSync(file, text)
  const pending = receipt()
  pending.store()
  const main = git("rev-parse", "origin/main")
  const other = join(root, ".git/other")
  git("remote", "set-url", "--push", "origin", other)
  await assert.rejects(recover(), /destination/u)
  git("config", "--unset", "remote.origin.pushurl")
  for (const point of ["fetch", "commit-tree"]) {
    const change = during((args, opts) => {
      if (!args.includes(point)) return
      const result = spawnSync("git", args, opts)
      git("remote", "set-url", "--push", "origin", other)
      return result
    })
    await assert.rejects(recover({ spawnGit: change }), /destination changed/u)
    assert.equal(git("rev-parse", "origin/main"), main)
    git("config", "--unset", "remote.origin.pushurl")
  }
  const result = await recover()
  assert.equal(result.commit, git("rev-parse", "origin/main"))
  assert.equal(git("show", `origin/main:${name}`), text.trim())
  assert.equal(fs.existsSync(pending.path), false)
})

test("a published card is recognized after the ordinary publisher unstages its own change", async () => {
  const { begin, recover, receipt, file, git } = await publicationDesk()
  git("commit", "--allow-empty", "-qm", "Branch work")
  const save = begin()
  writeFileSync(file, text)
  assert.ok((await save.stage()).ok)
  const published = save.commit()
  assert.equal(published.ok, true, published.stderr)
  receipt().store()
  assert.equal(git("show", `:${name}`), before.trim())
  const result = await recover()
  assert.equal(result.commit, published.commit)
  assert.equal(git("rev-list", "--count", "origin/main"), "2")
})

test("publication cannot use an unreadable new base or a change made as staging ends", async () => {
  const { begin, recover, receipt, file, git } = await publicationDesk()
  const next = join(file, "../new.md")
  const save = begin({ file: next, spawnGit: during(args => args.includes("ls-tree") && args.includes("t/s/new.md") && fs.existsSync(next) ? refused : null) })
  writeFileSync(next, text)
  git("commit", "--allow-empty", "-qm", "Advance")
  await assert.rejects(save.stage(), /published version/u)
  save.finish()
  rmSync(next)
  const added = begin({ file: next })
  writeFileSync(next, text)
  git("commit", "--allow-empty", "-qm", "Advance again")
  assert.ok((await added.stage()).ok)
  added.finish()
  git("restore", "--staged", "t/s/new.md")
  begin()
  writeFileSync(file, text)
  receipt().store()
  const change = during((args, opts) => {
    if (!args.includes("update-index")) return
    const result = spawnSync("git", args, opts)
    writeFileSync(file, "changed after staging")
    return result
  })
  await assert.rejects(recover({ spawnGit: change }), /staged card changed/u)
  assert.equal(readFileSync(file, "utf8"), "changed after staging")
  assert.equal(git("show", `origin/main:${name}`), before.trim())
})
