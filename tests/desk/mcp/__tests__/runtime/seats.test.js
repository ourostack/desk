import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { PassThrough } from "node:stream"
import { setTimeout } from "node:timers/promises"
import { removeTree } from "../_remove_tree.js"
import { runBoundedChild } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { startSeat, validateWork } from "../../../../../plugins/desk/mcp/src/runtime/seats.js"

const owned = []
after(async () => { for (const dir of owned) await removeTree(dir) })
const SEAT = "catalog/parser"
const WORK = "https://github.com/o/r/issues/12"
const NOW = Date.parse("2026-12-22T01:00:00Z")

function git(cwd, args, { allowFailure = false } = {}) {
  const run = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", windowsHide: true })
  if (run.status !== 0 && !allowFailure) throw new Error(run.stderr)
  return run
}

/** One shared Desk with the seat's card, and a `host(name)` whose clone starts seats from it. */
function shared() {
  const dir = mkdtempSync(path.join(tmpdir(), "seats-"))
  owned.push(dir)
  git(dir, ["init", "-q", "--bare", "-b", "main", "desk.git"])
  git(dir, ["clone", "-q", "desk.git", "seed"])
  const seed = path.join(dir, "seed")
  mkdirSync(path.join(seed, SEAT), { recursive: true })
  const card = (text) => {
    writeFileSync(path.join(seed, SEAT, "task.md"), text)
    git(seed, ["add", "-A"])
    git(seed, ["commit", "-q", "-m", "card"])
    git(seed, ["push", "-q", "origin", "HEAD:refs/heads/main"])
  }
  card("open\n")
  const host = (name, { clock = () => NOW, spawn = () => assert.fail("no GitHub lookup expected"), work = null, session = `${name}-session`, beforePush = () => {}, beforeFetch = () => {} } = {}) => {
    const clone = path.join(dir, name)
    if (git(dir, ["clone", "-q", "desk.git", name], { allowFailure: true }).status !== 0) git(clone, ["fetch", "-q", "origin"])
    const cardBlob = git(clone, ["rev-parse", `origin/main:${SEAT}/task.md`]).stdout.trim()
    return () => startSeat({ seat: SEAT, work, session, host: name, deskBranch: "main", cardBlob, git: (args, options) => { if (args[0] === "push") beforePush(); if (args[0] === "fetch") beforeFetch(); return git(clone, args, options) }, env: { XDG_STATE_HOME: path.join(dir, `${name}-state`) }, spawn, clock })
  }
  const refs = () => git(path.join(dir, "desk.git"), ["for-each-ref", "--format=%(refname)", "refs/seats/"]).stdout.trim()
  return { dir, host, card, refs }
}

const github = ({ owners = [], me = "me", fail = null }) => (command, args) => {
  assert.equal(command, "gh")
  if (fail) return { status: 1, stdout: "", stderr: `${fail}\nmore` }
  return { status: 0, stdout: args.includes("user") ? `${me}\n` : owners.join("\n") }
}

test("work belongs to its GitHub owner: someone else's is left alone, one's own and nobody's is started", () => {
  const { host, refs } = shared()
  const theirs = host("a", { work: WORK, spawn: github({ owners: ["alice", "bob"] }) })()
  assert.deepEqual(theirs, { reason: "owned_by:alice,bob", owner: "alice,bob", host: null })
  const unreadable = host("a", { work: WORK, spawn: github({ fail: "HTTP 502" }) })()
  assert.equal(unreadable.reason, "owner_unreadable:HTTP 502")
  for (const [run, reason] of [[{ status: null, error: new Error("spawnSync gh ENOENT") }, "spawnSync gh ENOENT"], [{ status: 4, stderr: "" }, "gh exited 4"]]) {
    assert.equal(host("a", { work: WORK, spawn: () => run })().reason, `owner_unreadable:${reason}`)
  }
  assert.equal(refs(), "")
  for (const owners of [["alice", "me"], []]) {
    const mine = host("a", { work: WORK, spawn: github({ owners }) })()
    assert.equal(mine.record.seat, SEAT)
    mine.leave()
  }
})

test("a second host sees the first one working and does nothing; it starts the seat once the first has left or shown nothing new for ten minutes", () => {
  let now = NOW
  const clock = () => now
  const { host, refs } = shared()
  // The first host's clock is a day behind, and neither host is misled by it.
  const first = host("a", { clock: () => now - 24 * 3_600_000 })()
  const look = host("b", { clock })
  assert.deepEqual(look(), { reason: "running_on:a", owner: "a-session", host: "a" })
  now += 9 * 60_000
  first.active()
  now += 2 * 60_000
  assert.equal(look().reason, "running_on:a", "it has shown something new since the last look")
  now += 9 * 60_000
  assert.equal(look().reason, "running_on:a")
  now += 2 * 60_000
  const second = look()
  assert.equal(second.record.host, "b")
  second.leave()
  assert.equal(refs(), "")
})

test("when both start together, the later one stands down, at once or before it publishes", () => {
  // `a` starts in the moment between b's look and b showing itself.
  const together = (aAt, bAt) => {
    const { host } = shared()
    let a = null
    const b = host("b", { clock: () => NOW + bAt, beforePush: () => { a ??= host("a", { clock: () => NOW + aAt })() } })()
    return { a, b }
  }
  const { b: standsDown } = together(0, 1000)
  assert.equal(standsDown.reason, "running_on:a")
  const { a, b } = together(1000, 0)
  assert.equal(b.overtaken(), null)
  assert.equal(a.overtaken().owner, "b-session")
  assert.equal(together(0, 0).b.reason, "running_on:a", "in the same instant, every host picks the same one")
})

test("a session whose process is gone on this host is not on the seat", () => {
  const { host } = shared()
  const gone = spawnSync(process.execPath, ["-e", ""]).pid
  const real = process.pid
  Object.defineProperty(process, "pid", { value: gone, configurable: true })
  try { host("a", { session: "crashed" })() } finally { Object.defineProperty(process, "pid", { value: real, configurable: true }) }
  assert.equal(host("a", { session: "next" })().record.session, "next")
})

test("a card that changed since it was read is not worked from the old copy", () => {
  const { dir, host, card, refs } = shared()
  const start = host("a")
  card("done\n")
  assert.equal(start().reason, "card_changed")
  assert.equal(refs(), "")
  const working = host("a")()
  assert.equal(working.overtaken(), null)
  const clone = path.join(dir, "a")
  writeFileSync(path.join(clone, SEAT, "task.md"), "the session's own notes\n")
  git(clone, ["commit", "-q", "-a", "-m", "own edit"])
  assert.equal(working.overtaken(), null, "a session's own edit to its copy of the card is not somebody else's work")
  card("done elsewhere\n")
  assert.equal(working.overtaken().reason, "card_changed", "a session that finds the work done publishes nothing")
})

test("a Desk that can't be read is tried again, then holds only this seat and says why", () => {
  const { host } = shared()
  const failing = (times) => host("a", { beforeFetch: () => { if (times-- > 0) throw new Error("origin unreachable") } })()
  assert.equal(failing(2).record.seat, SEAT)
  assert.equal(shared().host("a", { beforeFetch: () => { throw new Error("origin unreachable") } })().reason, "activity_unreadable:origin unreachable")
})

test("work is a GitHub issue or pull request URL, or nothing", () => {
  assert.equal(validateWork(undefined, "work"), null)
  assert.equal(validateWork(` ${WORK} `, "work"), WORK)
  for (const bad of ["12", 12, "https://github.com/o/r/tree/main", "https://example.com/o/r/issues/1"]) assert.throws(() => validateWork(bad, "work"), (error) => error.shape.code === "launch-mission-invalid")
})

test("a worker that prints nothing until it finishes still counts as working", async () => {
  let seen = 0
  const run = await runBoundedChild({ spawn, cmd: process.execPath, args: ["-e", "setTimeout(() => {}, 1000)"], env: process.env, timeoutMs: 120_000, maxBytes: 1000, platform: process.platform, activityMs: 50, onActivity: () => { seen += 1 } })
  assert.equal(run.kind, "closed")
  assert.ok(seen > 1)
})

test("a worker that printed something and then hangs stops counting as working", async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => {} })
  let seen = 0
  const run = runBoundedChild({ spawn: () => child, timeoutMs: 120_000, maxBytes: 1000, platform: process.platform, activityMs: 20, onActivity: () => { seen += 1 } })
  child.stdout.write("one event\n")
  await setTimeout(100)
  const once = seen
  await setTimeout(300)
  assert.equal(seen, once)
  child.stderr.write("another\n")
  await setTimeout(100)
  assert.equal(seen, once + 1)
  child.emit("close", 0)
  assert.equal((await run).stdout, "one event\n")
})
