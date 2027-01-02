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
import { readSeats, startSeat, validateWork } from "../../../../../plugins/desk/mcp/src/runtime/seats.js"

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
  const host = (name, { clock = () => NOW, spawn = () => assert.fail("no GitHub lookup expected"), work = null, session = `${name}-session`, beforePush = () => {}, push = (run) => run(), beforeFetch = () => {} } = {}) => {
    const clone = path.join(dir, name)
    if (git(dir, ["clone", "-q", "desk.git", name], { allowFailure: true }).status !== 0) git(clone, ["fetch", "-q", "origin"])
    const cardBlob = git(clone, ["rev-parse", `origin/main:${SEAT}/task.md`]).stdout.trim()
    return () => startSeat({ seat: SEAT, work, session, host: name, deskBranch: "main", cardBlob, git: (args, options) => { if (args[0] === "push") { beforePush(); return push(() => git(clone, args, options)) } if (args[0] === "ls-remote") beforeFetch(); return git(clone, args, options) }, env: { XDG_STATE_HOME: path.join(dir, `${name}-state`) }, spawn, clock })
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

test("a seat that ends or shows itself again while it's being read doesn't stop the others from being read", () => {
  const { dir, host } = shared()
  const clone = path.join(dir, "oak")
  const first = host("oak")()
  for (const change of [() => first.active(), () => first.leave()]) {
    const seats = readSeats({
      git: (args, options) => { if (args[0] === "fetch") change(); return git(clone, args, options) },
      host: "elm", env: { XDG_STATE_HOME: mkdtempSync(path.join(dir, "elm-")) }, clock: () => NOW, staleMs: 600_000,
    })
    assert.deepEqual([...seats.values()].map(({ record }) => record.session), ["oak-session"])
  }
})

test("a seat that comes free while it's being read is taken", () => {
  const { dir, host } = shared()
  const first = host("oak")()
  let looks = 0
  const second = host("elm", { beforeFetch: () => { if (++looks === 2) first.leave() } })()
  assert.equal(second.record?.session, "elm-session")
  assert.equal(second.before, null, "nobody went silent")
  assert.equal(second.leave(), true)
  assert.equal(git(dir, ["ls-remote", "desk.git", "refs/seats/*"]).stdout, "")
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

test("when both start together, one gets the seat and the other is told who has it", () => {
  const { host } = shared()
  let a = null
  // `a` starts in the moment between b's look and b's push.
  const b = host("b", { beforePush: () => { a ??= host("a")() } })()
  assert.equal(a.record.host, "a")
  assert.deepEqual(b, { reason: "running_on:a", owner: "a-session", host: "a" })
  assert.equal(a.overtaken(), null)
})

test("two that replace the same dead session: one gets the seat", () => {
  let now = NOW
  const { host } = shared()
  host("gone", { clock: () => now })()
  const looks = Object.fromEntries(["a", "b"].map((name) => [name, host(name, { clock: () => now })]))
  for (const look of Object.values(looks)) assert.equal(look().reason, "running_on:gone")
  now += 11 * 60_000
  let a = null
  const b = host("b", { clock: () => now, beforePush: () => { a ??= looks.a() } })()
  assert.equal(a.record.host, "a")
  assert.equal(b.reason, "running_on:a")
})

test("a session that was replaced while it was silent learns it, and doesn't take the seat back", () => {
  let now = NOW
  const { host, refs } = shared()
  const slept = host("a", { clock: () => now })()
  const look = host("b", { clock: () => now })
  look()
  now += 11 * 60_000
  const next = look()
  assert.equal(next.record.host, "b")
  assert.equal(slept.active(), false)
  assert.equal(slept.overtaken().reason, "running_on:b")
  slept.leave()
  now += 1000
  assert.equal(next.active(), true)
  next.leave()
  assert.equal(refs(), "")
  assert.equal(next.active(), false, "a seat that is gone isn't taken again by the one that had it")
})

test("a push that arrived without its answer still gives the seat, and one that didn't arrive isn't a replacement", () => {
  const { host } = shared()
  let kept = { status: 1, stdout: "", stderr: "connection reset" }
  let lose = "answer"
  let at = NOW
  const session = host("a", { clock: () => (at += 1000), push: (run) => { if (lose === "push") return kept; const done = run(); return lose === "answer" ? kept : done } })()
  assert.equal(session.record.host, "a")
  assert.equal(session.active(), true)
  lose = "push"
  assert.equal(session.active(), null)
  for (const silent of [{ status: null, stderr: "", error: new Error("timed out") }, { status: 1, stderr: "" }]) {
    kept = silent
    assert.equal(session.active(), null)
  }
  lose = null
  assert.equal(session.active(), true)
  assert.equal(session.overtaken(), null)
})

test("a second look that finds our own seat still says who was replaced", () => {
  let now = NOW
  let lose = true
  let unread = false
  const { host } = shared()
  host("a")()
  const look = host("b", {
    clock: () => (now += 1),
    push: (run) => { const done = run(); if (!lose) return done; lose = false; unread = true; return { status: 1, stdout: "", stderr: "connection reset" } },
    beforeFetch: () => { if (unread) { unread = false; throw new Error("origin unreachable") } },
  })
  assert.equal(look().reason, "running_on:a")
  now += 11 * 60_000
  assert.equal(look().before?.host, "a")
})

test("a seat whose release didn't arrive is released once more, and leaving says whether the seat is gone", () => {
  const refused = { status: 1, stdout: "", stderr: "connection reset" }
  let push = (run) => run()
  let read = () => {}
  const leaves = (next, left, beforeRead = () => {}) => {
    const { host, refs } = shared()
    const session = host("a", { push: (run) => push(run), beforeFetch: () => read() })()
    ;[push, read] = [next, beforeRead]
    const gone = session.leave()
    ;[push, read] = [(run) => run(), () => {}]
    assert.equal(refs() === "", left === "gone")
    return gone
  }
  let lost = 1
  assert.equal(leaves((run) => (lost-- > 0 ? refused : run()), "gone"), true)
  assert.equal(leaves((run) => { run(); return refused }, "gone"), true, "only the answers got lost")
  assert.equal(leaves(() => refused, "there"), false)
  assert.equal(leaves(() => refused, "there", () => { throw new Error("no network") }), false, "nobody can tell")
})

test("a push that arrives late is still this session's own", () => {
  const { host } = shared()
  let at = NOW
  let held = null
  let hold = false
  const session = host("a", { clock: () => (at += 1000), push: (run) => { if (hold) { hold = false; held = run; return { status: 1, stdout: "", stderr: "timed out" } } held?.(); held = null; return run() } })()
  hold = true
  assert.equal(session.active(), null)
  assert.equal(session.active(), true)
  assert.equal(session.overtaken(), null)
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
