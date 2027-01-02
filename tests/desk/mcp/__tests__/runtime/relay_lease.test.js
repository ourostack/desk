// One relays poll at a time, inside its time: a pass leaves the relays to a live one, takes over from a dead or lapsed one, stops reading when
// its time is up while keeping what each relay learnt, and writes nothing once a newer pass has the lease.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { createWorkJournal } from "../../../../../plugins/desk/mcp/src/factory/work-journal.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { takeLease } from "../../../../../plugins/desk/mcp/src/runtime/poll-lease.js"
import { pollRelays, readRelayConfig, readRelayStates, relayStatusLines } from "../../../../../plugins/desk/mcp/src/runtime/relays.js"
import { NOW, MIN, IMMEDIATE, MERGE, setup, runsRoute, mergeWorld } from "./_relays_helpers.js"

const SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
const leaseOf = (w) => `${w.paths.state}.lease`
const holdLease = (w, { until, token = "other-pass", pid = 424242 }) =>
  writeFileSync(leaseOf(w), JSON.stringify({ pid, token, startedAt: new Date(NOW).toISOString(), until: new Date(until).toISOString() }))
const quietDispatch = async () => {
  const w = await setup([IMMEDIATE])
  w.world.on("GET", runsRoute, () => ({ workflow_runs: [] }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  return w
}

test("relays poll: a second pass leaves the relays to a live one, and a dead or lapsed holder keeps nobody out", async () => {
  const w = await quietDispatch()
  const poll = (at, alive) => pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect: w.world.connect, now: at, alive })
  const until = Date.now() + 5 * MIN
  holdLease(w, { until })
  const left = await poll(NOW, () => true)
  assert.deepEqual(left.busy, { pid: 424242, until: new Date(until).toISOString() })
  assert.match(left.status[0], /^another relays poll has the relays, so this one left them to it/u)
  assert.equal(w.world.reads.length, 0, "the live pass keeps the relays to itself")
  assert.equal(readRelayStates(w.paths.state)[IMMEDIATE.name], undefined)

  const taken = await poll(NOW, () => false)
  assert.equal(taken.busy, undefined, "a holder whose process is gone holds nothing")
  assert.ok(w.world.reads.length > 0)
  assert.equal(readRelayStates(w.paths.state)[IMMEDIATE.name].lastOkAt, new Date(NOW).toISOString())
  assert.equal(existsSync(leaseOf(w)), false, "a pass gives its lease up when it ends")

  holdLease(w, { until: Date.now() - 1 })
  const lapsed = await poll(NOW + MIN, () => true)
  assert.equal(lapsed.busy, undefined, "a live holder past its time holds nothing")
  assert.equal(readRelayStates(w.paths.state)[IMMEDIATE.name].lastOkAt, new Date(NOW + MIN).toISOString())

  writeFileSync(leaseOf(w), "{half a record")
  assert.equal((await poll(NOW + 2 * MIN, () => true)).busy, undefined, "a lease that cannot be read keeps nobody out")
})

test("a lease taken while another pass judges it: one that vanished is taken, one replaced meanwhile goes back to its holder", async () => {
  const file = path.join(await mkTempRoot("desk-lease-"), "poll.lease")
  const until = Date.now() + MIN
  const record = (token, pid = 7) => JSON.stringify({ pid, token, startedAt: new Date().toISOString(), until: new Date(until).toISOString() })
  writeFileSync(file, "{}")
  const first = takeLease(file, { until, alive: () => true })
  assert.equal(first.holds(), true, "a file with no lease in it is nobody's")
  rmSync(file)
  assert.equal(first.holds(), false, "a lease that is gone is nobody's")
  first.release()

  writeFileSync(file, record("lapsed"))
  const vanished = takeLease(file, { until, alive: () => { rmSync(file); return false } })
  assert.equal(vanished.holds(), true)
  vanished.release()
  assert.equal(existsSync(file), false)

  writeFileSync(file, record("lapsed"))
  const replaced = takeLease(file, { until, alive: () => { writeFileSync(file, record("newer", 8)); return false } })
  assert.deepEqual(replaced.busy, { pid: 8, until: new Date(until).toISOString() })
  assert.equal(JSON.parse(readFileSync(file, "utf8")).token, "newer", "the newer holder keeps its lease")

  writeFileSync(file, record("lapsed"))
  const spoilt = takeLease(file, { until, alive: () => { writeFileSync(file, "{}"); return false } })
  assert.deepEqual(spoilt.busy, { pid: null, until: null }, "a lease that changed under it is left alone, even if it cannot be read")
})

test("relays poll: a lease path it cannot read fails the poll instead of skipping the lease", { skip: process.platform === "win32" }, async () => {
  const w = await quietDispatch()
  mkdirSync(leaseOf(w))
  await assert.rejects(pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect: w.world.connect, now: NOW }), { code: "EISDIR" })
  assert.equal(w.world.reads.length, 0)
})

test("relays poll: a pass out of time stops reading, saves each relay as it ends and carries on from there next poll", async () => {
  const w = await setup([IMMEDIATE, MERGE])
  w.world.on("GET", runsRoute, () => ({ workflow_runs: [] }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  mergeWorld(w.world)
  let hang = true
  let savedBeforeTheEnd
  const connect = async (account, options = {}) => {
    const api = await w.world.connect(account, options)
    return { ...api, get: async (route, rest) => {
      if (!hang || !/\/pulls\/7$/u.test(route)) return api.get(route, rest)
      return new Promise((resolve, reject) => {
        const never = setTimeout(() => reject(Object.assign(new Error("the read was never stopped"), { code: "test_never_stopped" })), 3000)
        options.signal?.addEventListener("abort", () => {
          clearTimeout(never)
          savedBeforeTheEnd = readRelayStates(w.paths.state)[IMMEDIATE.name]?.lastOkAt
          reject(options.signal.reason)
        }, { once: true })
      })
    } }
  }
  // The runner started this pass long ago, so it has the least time a pass gets, and the clock says that is nearly over.
  let first = true
  const clock = () => {
    const at = Date.now()
    if (first) {
      first = false
      return at
    }
    return at + 15_000 - 50
  }
  const result = await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW, clock, startedAt: Date.now() - 10 * MIN })
  const merge = readRelayStates(w.paths.state)[MERGE.name]
  assert.equal(merge.lastErrorCode, "relays_poll_out_of_time")
  assert.equal(merge.lastOkAt, undefined)
  assert.deepEqual(result.errors.map(({ relay, code }) => [relay, code]), [[MERGE.name, "relays_poll_out_of_time"]])
  assert.ok(Object.keys(merge.cache).some((route) => route.includes("labels=merge-when-green")), "what it read before the time ran out is kept")
  assert.equal(savedBeforeTheEnd, new Date(NOW).toISOString(), "the relay that finished was saved before the pass ended")
  assert.equal(typeof merge.lastPoll.ms, "number")
  assert.equal(existsSync(leaseOf(w)), false)
  const [, line] = relayStatusLines(readRelayConfig(w.paths.config), { ...readRelayStates(w.paths.state), [MERGE.name]: { ...merge, lastPoll: { ...merge.lastPoll, ms: 34_000 } } }, NOW)
  assert.match(line, /, last poll took 34s/u, "a slow relay says how long its last poll took")

  hang = false
  const before = w.world.notModified
  const next = await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW + MIN })
  assert.deepEqual(next.errors, [])
  assert.ok(w.world.notModified > before, "the next pass asks GitHub with what the last one kept")
  assert.equal(readRelayStates(w.paths.state)[MERGE.name].lastOkAt, new Date(NOW + MIN).toISOString())
})

test("relays poll: a pass whose lease a newer pass took writes nothing more", async () => {
  const w = await quietDispatch()
  const connect = async (account, options) => {
    const api = await w.world.connect(account, options)
    return { ...api, get: async (route, rest) => {
      holdLease(w, { until: Date.now() + 5 * MIN, token: "newer-pass" })
      return api.get(route, rest)
    } }
  }
  await assert.rejects(pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW }), { code: "relays_lease_lost" })
  assert.equal(readRelayStates(w.paths.state)[IMMEDIATE.name], undefined)
  assert.equal(JSON.parse(readFileSync(leaseOf(w), "utf8")).token, "newer-pass", "the newer pass keeps its lease")
})

test("relays poll: a relay that cannot save ends the pass only after every other relay has settled", async () => {
  const w = await setup([IMMEDIATE, MERGE])
  w.world.on("GET", runsRoute, () => ({ workflow_runs: [] }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  mergeWorld(w.world)
  let mergeSettled = false
  const connect = async (account, options) => {
    const api = await w.world.connect(account, options)
    return { ...api, get: async (route, rest) => {
      if (runsRoute.test(route)) holdLease(w, { until: Date.now() + 5 * MIN, token: "newer-pass" })
      if (/\/pulls\/7$/u.test(route)) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        mergeSettled = true
      }
      return api.get(route, rest)
    } }
  }
  await assert.rejects(pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW }), { code: "relays_lease_lost" })
  assert.equal(mergeSettled, true, "the pass kept its time limits until the other relay was done")
})

test("relays poll: the runner's start time sets the pass's time, and the lease ends inside Shepherd's two minutes", async () => {
  const w = await quietDispatch()
  const startedAt = Date.now() - 30_000
  let until
  await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect: w.world.connect, now: NOW, startedAt, onLease: (at) => { until = at } })
  assert.equal(until - startedAt, 105_000)
})

test("relays poll: a pass still running when its lease ends stops itself, so it never runs beside the next one", async (t) => {
  const w = await quietDispatch()
  const waiting = []
  let wedged = true
  // Reads that ignore the stop, as a wedged call would.
  const connect = async (account, options) => {
    const api = await w.world.connect(account, options)
    return { ...api, get: (route, rest) => (wedged ? new Promise((resolve, reject) => waiting.push(() => api.get(route, rest).then(resolve, reject))) : api.get(route, rest)) }
  }
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const stopped = []
  const out = []
  const io = { stdout: { write: (text) => out.push(text) }, stderr: { write: () => {} } }
  const running = runDrainsCli({ argv: ["relays", "poll", "--config", w.paths.config, "--state", w.paths.state], script: SCRIPT, io, now: () => NOW, connect, signedIn: () => [],
    env: { ...process.env, DESK_DRAINS_POLL_STARTED_AT: String(Date.now()) }, outlived: (thing) => stopped.push(thing) })
  while (!waiting.length) await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(104_000)
  assert.deepEqual(stopped, [], "the lease has not ended yet")
  t.mock.timers.tick(2_000)
  assert.deepEqual(stopped, ["relays poll"])
  wedged = false
  while (waiting.length) waiting.shift()()
  assert.equal(await running, 0)
  assert.equal(readRelayStates(w.paths.state)[IMMEDIATE.name].lastErrorCode, "relays_poll_out_of_time")
})

test("relays poll: a journal Git cannot reach stops only its own relay, and the others still poll", { skip: process.platform === "win32" }, async () => {
  const w = await setup([])
  w.world.on("GET", runsRoute, () => ({ workflow_runs: [] }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  const originDir = path.join(w.dir, "journal.git")
  const origin = pathToFileURL(originDir).href
  const env = { ...process.env, XDG_STATE_HOME: w.dir, GIT_ALLOW_PROTOCOL: "file" }
  const git = (...args) => execFileSync("git", args, { env, stdio: "pipe", encoding: "utf8" }).trim()
  git("init", "--bare", "-q", originDir)
  const clone = path.join(w.dir, "clone")
  git("clone", "-q", "--no-local", origin, clone)
  const journal = createWorkJournal({ repo: clone, card: "merge-when-green:github.com/o/pages", env })
  assert.equal(await journal.swap(null, { schema: "desk.merge-queue/1", pulls: {} }), true)
  const journalled = { ...MERGE, account: "relay-bot", mergeJournal: { clone, origin, initialCommit: git("-C", originDir, "rev-parse", journal.ref) } }
  // A Git whose every call to the journal's server finds no network.
  const bin = path.join(w.dir, "offline-bin")
  mkdirSync(bin)
  writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do case "$a" in fetch|ls-remote|push) echo "fatal: unable to access 'https://example.invalid/journal.git/': Could not resolve host: example.invalid" >&2; exit 128;; esac; done\nexec "${execFileSync("sh", ["-c", "command -v git"], { env, encoding: "utf8" }).trim()}" "$@"\n`, { mode: 0o755 })
  writeFileSync(w.paths.config, JSON.stringify({ relays: [journalled, { ...IMMEDIATE, account: "relay-bot" }] }))
  const poll = async (at, pathWith) => {
    let out = ""
    const io = { stdout: { write: (text) => { out += text } }, stderr: { write: () => {} } }
    const code = await runDrainsCli({ argv: ["relays", "poll", "--config", w.paths.config, "--state", w.paths.state], script: SCRIPT, io, now: () => at,
      connect: w.world.connect, signedIn: () => [], env: { ...env, PATH: pathWith } })
    return { code, errors: out ? JSON.parse(out).errors.map(({ relay, code }) => [relay, code]) : null }
  }
  assert.deepEqual(await poll(NOW, `${bin}${path.delimiter}${env.PATH}`), { code: 0, errors: [[MERGE.name, "work_journal_unreachable"]] })
  assert.equal(readRelayStates(w.paths.state)[IMMEDIATE.name].lastOkAt, new Date(NOW).toISOString(), "the relay with no journal polled")
  const later = await poll(NOW + MIN, env.PATH)
  assert.equal(later.code, 0, "a journal first reached on a later pass opens as a new one")
  assert.ok(!later.errors.some(([, code]) => code === "work_journal_unreachable"))
  assert.ok(readRelayStates(w.paths.state)[MERGE.name].journalPin, "and is pinned once it has opened")
})
