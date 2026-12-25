import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFile, execFileSync } from "node:child_process"
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { mkTempRoot } from "../_temp_roots.js"
import { ensureIdentity, loadIdentity, signHeartbeat } from "../../../../../plugins/desk/mcp/src/runtime/keeper-identity.js"
import { ackKeepers, pollKeepers, readKeeperConfig } from "../../../../../plugins/desk/mcp/src/runtime/keepers.js"
import { deliverFindings } from "../../../../../plugins/desk/mcp/src/runtime/keeper-delivery.js"
import { readKeeperInputs } from "../../../../../plugins/desk/mcp/src/runtime/keeper-inputs.js"
import { updateFileSync } from "../../../../../plugins/desk/mcp/src/util/update-file.js"

const cli = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
const exec = promisify(execFile)
const receiver = `
require("node:stream/consumers").json(process.stdin).then(request => {
  const { readFileSync, writeFileSync } = require("node:fs")
  const { DatabaseSync } = require("node:sqlite")
  const contract = { protocol: "desk-keeper-delivery-v1", idempotent: true, store: "team" }
  const mode = process.argv[2]
  if (request.method === "probe") {
    if (mode === "invalid") { console.log("not JSON"); process.exit(0) }
    if (mode === "different") contract.store = "other"
    if (mode === "unsafe") contract.idempotent = false
    console.log(JSON.stringify(contract))
    process.exit(0)
  }
  if (request.method !== "ensure" || request.store !== contract.store || request.protocol !== contract.protocol) process.exit(2)
  if (mode === "partial") request.items = request.items.slice(0, 1)
  const db = new DatabaseSync(process.argv[1])
  db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE")
  for (const item of request.items) {
    const inserted = db.prepare("INSERT OR IGNORE INTO receipts VALUES (?, ?, ?)").run(item.key, item.message, item.revision ?? null)
    if (inserted.changes) db.exec("UPDATE work SET actions=actions+1")
    db.prepare("INSERT INTO calls VALUES (?)").run(item.key)
  }
  db.exec("COMMIT")
  db.close()
  if (mode === "hang") {
    process.on("SIGTERM", () => {})
    writeFileSync(process.argv[3], String(process.pid))
    setTimeout(() => { writeFileSync(process.argv[3], "expired"); process.exit(1) }, 18000)
  } else {
    if (mode === "lost") process.exit(1)
    if (mode === "replaced") {
      const queue = JSON.parse(readFileSync(process.argv[3], "utf8"))
      writeFileSync(process.argv[3], JSON.stringify({ ...queue, store: "other" }))
    }
    if (mode === "stale") { console.log(JSON.stringify({ ...contract, handled: [process.argv[3]] })); process.exit(0) }
    console.log(JSON.stringify({ ...contract, handled: request.items.map(item => item.key) }))
  }
}).catch(error => {
  console.error(error)
  process.exitCode = 1
})
`

async function world(t) {
  const root = await mkTempRoot("keeper-delivery-")
  const queue = path.join(root, "findings.json")
  const database = path.join(root, "actions.sqlite")
  const db = new DatabaseSync(database)
  t.after(() => db.close())
  db.exec("CREATE TABLE receipts (key TEXT PRIMARY KEY, message TEXT, revision TEXT); CREATE TABLE work (actions INTEGER); INSERT INTO work VALUES (0); CREATE TABLE calls (key TEXT)")
  const actions = () => db.prepare("SELECT actions FROM work").get().actions
  const attempts = () => db.prepare("SELECT key FROM calls").all().map(row => row.key)
  const empty = JSON.stringify({ version: 1, store: "team", entries: [] })
  writeFileSync(queue, empty, { mode: 0o600 })
  const route = (mode, extra = queue) => [process.execPath, "-e", receiver, database, mode, extra]
  const host = (name) => {
    const state = path.join(root, name)
    const home = path.join(state, "ouroboros-skills", "desk", "drains")
    const desk = path.join(root, `${name}-clone`)
    mkdirSync(desk)
    ensureIdentity(path.join(home, "keeper-identity"))
    const card = (slug, step) => snapshot(desk, step, slug)
    const follow = peer => {
      if (!existsSync(path.join(desk, ".git"))) git(desk, "init", "-q")
      git(desk, "fetch", "-q", peer.desk, "HEAD")
      git(desk, "checkout", "--detach", "-q", "FETCH_HEAD")
    }
    const gone = [path.join(root, "gone")]
    const configure = (mode) => writeFileSync(path.join(home, "keepers.json"), JSON.stringify({
      host: name, desks: [desk], delivery: { queue, deskIds: ["team"], receivers: [gone, route(mode)] },
    }))
    const run = async (verb, ...args) => {
      const { stdout } = await exec(process.execPath, [cli, "keepers", verb, ...args], {
        env: { ...process.env, XDG_STATE_HOME: state, GIT_ALLOW_PROTOCOL: "file" }, timeout: 25_000,
      })
      return JSON.parse(stdout)
    }
    return { card, configure, run, home, desk, follow }
  }
  const send = (findings, receivers, options = {}) => deliverFindings({
    config: { host: "one", delivery: { queue, receivers } }, findings, inputs: { sources: [] }, limit: 20, ...options,
  })
  return { root, host, actions, attempts, queue, empty, db, route, send }
}

const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
  { timeout: 8000, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, encoding: "utf8" }).trim()

function snapshot(dir, step, slug = "x") {
  mkdirSync(path.join(dir, "work", slug), { recursive: true })
  if (!existsSync(path.join(dir, ".git"))) git(dir, "init", "-q")
  writeFileSync(path.join(dir, "work", slug, "task.md"), `---\nstatus: ${step ? "active" : "done"}\n---\n\n**Next step:** ${step}\n`)
  git(dir, "add", "--", `work/${slug}/task.md`)
  git(dir, "commit", "-qm", "update work")
  return git(dir, "rev-parse", "HEAD")
}

function keeper(w, host, roots, deskIds, endings = []) {
  const now = Date.parse("2026-12-24T13:00:00Z")
  const dir = path.join(w.root, `identity-${host}`)
  ensureIdentity(dir)
  return pollKeepers({
    config: { host, peers: [], delivery: { queue: w.queue, receivers: [w.route("reply")], deskIds }, desks: roots },
    inputs: readKeeperInputs({ desks: roots, deskIds, now }), now, endings, identity: loadIdentity(dir), heartbeatDir: w.root,
  })
}

test("R2046-1: disconnect keeps shared peer diagnoses off both delivery paths without rearming them", { timeout: 45_000 }, async t => {
  const w = await world(t)
  const now = Date.parse("2026-12-24T13:00:00Z")
  const identity = name => {
    const dir = path.join(w.root, name)
    ensureIdentity(dir)
    return loadIdentity(dir)
  }
  const ids = { remote: identity("remote"), direct: identity("direct"), missing: identity("missing") }
  const peers = Object.entries(ids).map(([host, id]) => ({ host, publicKey: id.publicKey, ...(host === "direct" ? { ssh: "direct" } : {}) }))
  const paths = { state: path.join(w.root, "poll.json") }
  const desk = path.join(w.root, "team")
  snapshot(desk, "", "a")
  const inputs = readKeeperInputs({ desks: [desk], deskIds: ["team"], now })
  const args = {
    identity: identity("watcher"), now, clock: () => now, paths, inputs, heartbeatDir: w.root, ackCommand: ["drains"],
    read: (_, host) => host === "missing" ? null : signHeartbeat({ identity: ids[host], host, now: now - 3_600_000 }),
  }
  const run = (disconnected, target) => pollKeepers({
    ...args, config: { host: "watcher", peers, ...target, ...(disconnected ? { repo: path.join(w.root, "disconnected") } : {}) },
    endings: disconnected ? [{ card: "work/a", at: "2026-12-24T10:00:00Z", ending: { kind: "waiting", on: "review", expires: "2026-12-24T12:00:00Z" } }] : [],
    reconcileImpl: async () => disconnected ? { mode: "act", managed: [], counts: { human_gate: 1 }, entries: [
      { card: "work/b", result: "human_gate", gate: { kind: "mfa", attempt: { command: ["fixture"], error: "confirmation required" } } },
    ] } : null,
  })
  const session = { session: "owner" }
  const shared = { desks: [desk], delivery: { queue: w.queue, receivers: [w.route("reply")], deskIds: ["team"] } }
  const first = await run(true, session)
  const poll = await run(true, shared)
  t.diagnostic(`Disconnected: ${first.wakes[0].message.split("\n")[0]} actions=${w.actions()}`)
  assert.equal(poll.findings.length, 6)
  assert.equal(w.actions(), 4)
  assert.match(first.wakes[0].message, /4 findings/u)
  assert.doesNotMatch(first.wakes[0].message, /peer_unverifiable/u)
  for (const term of ["wait_expired", "human_gate", "own_heartbeat_unpublished", "peer_silent"]) assert.ok(first.wakes[0].message.includes(term))
  for (const [i, disconnected] of [false, true, false].entries()) {
    const legacy = await run(disconnected, session)
    if (legacy.wakes.length) ackKeepers({ paths, wake: legacy.wakes[0].id, now })
    const before = w.actions()
    await run(disconnected, shared)
    if (i === 0) {
      assert.equal(w.actions() - before, 2)
      assert.match(legacy.wakes[0].message, /peer_unverifiable.*missing/u)
    } else if (disconnected) assert.doesNotMatch(legacy.wakes[0].message, /peer_unverifiable/u)
    else {
      assert.equal(w.actions(), before)
      assert.ok(legacy.wakes.every(wake => !/remote|missing/u.test(wake.message)))
      t.diagnostic(`Recovery: ${w.actions() - before} repeated peer actions`)
    }
  }
  const offline = await pollKeepers({
    ...args, endings: [], read: () => null,
    config: { host: "watcher", peers, ...session, repo: path.join(w.root, "disconnected") },
  })
  assert.doesNotMatch(offline.wakes[0].message, /peer_unverifiable/u)
})

test("R2046-2: a no-change survivor reads the interrupted winner even with a clock 661 seconds ahead", async t => {
  const w = await world(t)
  await w.send([wait(1)], [w.route("invalid")])
  const pending = readFileSync(w.queue, "utf8")
  writeFileSync(w.queue, `${w.empty}\n`)
  assert.throws(() => updateFileSync(w.queue, () => pending, { durable: true, rename: (from, to) => {
    if (to === w.queue) throw new Error("interrupted after claim")
    renameSync(from, to)
  } }), /interrupted after claim/u)
  const ahead = Date.now() + 661_000
  t.mock.method(Date, "now", () => ahead)
  await w.send([], [w.route("reply")])
  assert.equal(w.actions(), 1)
  assert.equal(w.attempts()[0], JSON.parse(pending).entries[0].key)
})

test("R2046-2: the faster clock cannot discard a live winning stage", async t => {
  const w = await world(t)
  let observed
  const ahead = Date.now() + 661_000
  updateFileSync(w.queue, () => "winner", { durable: true, newestWins: true, rename: (from, to) => {
    renameSync(from, to)
    if (to === w.queue) return
    const clock = t.mock.method(Date, "now", () => ahead)
    updateFileSync(w.queue, text => {
      observed = text
      return text === "winner" ? null : "loser"
    }, { durable: true })
    clock.mock.restore()
  } })
  assert.equal(observed, "winner")
  assert.equal(readFileSync(w.queue, "utf8"), "winner")
})

test("R2046-3: delayed clone reads cannot produce a third occurrence after a clear and reopen", { timeout: 60_000 }, async t => {
  const w = await world(t)
  const a = path.join(w.root, "a-clone")
  const b = path.join(w.root, "b-clone")
  const old = snapshot(a, "assign")
  const clear = snapshot(a, "")
  const next = snapshot(a, "assign")
  git(w.root, "clone", "-q", a, b)
  const changes = []
  for (const [desk, version] of [[a, old], [b, old], [a, clear], [a, next], [b, old], [b, clear], [b, next]]) {
    git(desk, "checkout", "-q", version)
    const before = w.actions()
    await keeper(w, path.basename(desk), [desk], ["team"])
    changes.push(w.actions() - before)
  }
  t.diagnostic(`Delayed clone: committed actions per poll ${changes.join(",")}`)
  assert.deepEqual(changes, [1, 0, 0, 1, 0, 0, 0])
})

test("R2046-4: renewal counts do not change the key and identical waits on separate desks stay independent", { timeout: 40_000 }, async t => {
  const w = await world(t)
  const entries = Array.from({ length: 4 }, (_, n) => ({ card: "work/x", at: `2026-12-24T1${n}:00:00Z`,
    ending: { kind: "waiting", on: "review", blocks: "shipping", expires: "2026-12-25T00:00:00Z" } }))
  const changes = []
  for (const name of ["alpha", "beta"]) {
    const dir = path.join(w.root, name)
    snapshot(dir, "")
    for (const n of [3, 4]) {
      const before = w.actions()
      await keeper(w, name, [dir], [name], entries.slice(0, n))
      changes.push(w.actions() - before)
    }
  }
  t.diagnostic(`Two desks and wait renewals: ${changes.join(",")}`)
  assert.deepEqual(changes, [1, 0, 1, 0])
})

const expired = (n, id, on = "review") => ({
  card: "work/x", at: `2026-12-24T0${n}:00:00Z`,
  ending: { kind: "waiting", on, blocks: "release", wake: "fixture", expires: "2026-12-24T10:00:00Z", condition: { id, verified: true } },
})

test("R2046-4a: the CLI holds a ledger wait until it can attribute the card, while retaining the configuration notice", { timeout: 30_000 }, async t => {
  const w = await world(t)
  const h = w.host("watcher")
  const dir = path.join(h.home, "..", "turn-ends")
  mkdirSync(dir, { mode: 0o700 })
  const row = { ...expired(1, "a"), host: "headless", session: "fixture" }
  row.at = "2020-01-01T01:00:00Z"
  row.ending.expires = "2020-01-01T02:00:00Z"
  writeFileSync(path.join(dir, "fixture.jsonl"), `${JSON.stringify(row)}\n`, { mode: 0o600 })
  const file = path.join(h.home, "keepers.json")
  writeFileSync(file, JSON.stringify({ host: "watcher", delivery: { queue: w.queue, receivers: [w.route("reply")] } }))
  const unbound = await h.run("poll")
  const count = () => w.db.prepare("SELECT count(*) AS n FROM receipts WHERE message LIKE 'wait_expired%'").get().n
  const counts = [count()]
  h.card("x", "")
  h.configure("reply")
  await h.run("poll")
  counts.push(count())
  t.diagnostic(`Unbound then bound wait: cumulative actions ${counts.join(",")}`)
  assert.deepEqual(counts, [0, 1])
  assert.equal(unbound.findings.find(f => f.kind === "wait_expired").diagnosticOnly, true)
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM receipts WHERE message LIKE 'inputs_unconfigured%'").get().n, 1)
  writeFileSync(file, JSON.stringify({ host: "watcher", session: "owner" }))
  assert.match((await h.run("poll")).wakes[0].message, /wait_expired/u)
})

test("R2046-4b: a verified change of condition restarts the wait, rewording the same condition does not", { timeout: 30_000 }, async t => {
  const w = await world(t)
  const desk = path.join(w.root, "team")
  const now = Date.parse("2026-12-24T13:00:00Z")
  snapshot(desk, "")
  const inputs = readKeeperInputs({ desks: [desk], deskIds: ["team"], now })
  const dir = path.join(w.root, "identity")
  ensureIdentity(dir)
  const config = { host: "observer", peers: [], desks: [desk], delivery: { queue: w.queue, deskIds: ["team"], receivers: [w.route("reply")] } }
  const endings = []
  const changes = []
  for (const event of [expired(1, "a"), expired(2, "b"), expired(3, "a"), expired(4, "a", "approval")]) {
    endings.push(event)
    const before = w.actions()
    await pollKeepers({ config, inputs, endings, now, heartbeatDir: w.root, identity: loadIdentity(dir) })
    changes.push(w.actions() - before)
  }
  t.diagnostic(`Verified A, B, A, reworded A: ${changes.join(",")}`)
  assert.deepEqual(changes, [1, 1, 1, 0])
  await pollKeepers({ config, inputs, endings: endings.slice(0, 1), now, heartbeatDir: w.root, identity: loadIdentity(dir) })
  assert.equal(w.actions(), 3, "an older ledger cannot repeat the first occurrence")
  assert.deepEqual(JSON.parse(readFileSync(w.queue)).entries, [], "settled events need only a receipt digest")
})

test("R2046-5a: a readable card replacement supersedes earlier work even with an unreadable sibling", { timeout: 45_000 }, async t => {
  const w = await world(t)
  const desk = path.join(w.root, "team")
  const sibling = path.join(desk, "work", "other")
  mkdirSync(sibling, { recursive: true })
  git(desk, "init", "-q")
  const counts = []
  for (const step of ["one", "two", "one"]) {
    writeFileSync(path.join(sibling, "task.md"), step === "two" ? "---\n" : "---\nstatus: done\n---\n")
    git(desk, "add", "work/other/task.md")
    snapshot(desk, step)
    await keeper(w, "observer", [desk], ["team"])
    counts.push(w.db.prepare("SELECT count(*) AS n FROM receipts WHERE message LIKE '%team/work/x%'").get().n)
  }
  t.diagnostic(`Readable A, B with partial sibling, A: cumulative actions ${counts.join(",")}`)
  assert.deepEqual(counts, [1, 2, 3])
  snapshot(desk, "x".repeat(66 * 1024))
  await keeper(w, "observer", [desk], ["team"])
  snapshot(desk, "one")
  await keeper(w, "observer", [desk], ["team"])
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM receipts WHERE message LIKE 'unattended_work team/work/x%'").get().n, 3,
    "an unreadable card cannot establish that its previously observed work disappeared")
})

test("a peer alert that recurs after one observer cleared it replaces the other observer's old receipt", async t => {
  const w = await world(t)
  const finding = { kind: "peer_unverifiable", peer: "peer", why: "no heartbeat" }
  const run = (host, findings) => deliverFindings({
    config: { host, delivery: { queue: w.queue, receivers: [w.route("reply")] } }, findings, limit: 20,
  })
  await run("left", [finding])
  await run("right", [finding])
  await run("left", [])
  assert.equal(w.actions(), 1)
  await run("left", [finding])
  await run("right", [finding])
  assert.equal(w.actions(), 2)
  assert.equal(JSON.parse(readFileSync(w.queue)).entries.length, 1, "only the new occurrence stays active")
})

test("R2046-7: a delayed signed silence cannot repeat an action, but a newer heartbeat can go silent", { timeout: 30_000 }, async t => {
  const w = await world(t)
  const dir = path.join(w.root, "peer")
  ensureIdentity(dir)
  const peer = loadIdentity(dir)
  const t0 = Date.parse("2026-12-24T10:00:00Z")
  const later = t0 + 3_600_000
  const changes = []
  for (const [host, at, now] of [
    ["left", t0, later],
    ["right", t0, t0], // The other observer sees the same signed time as fresh. Only a newer heartbeat can clear the alert.
    ["left", t0, later],
    ["left", later, later],
    ["right", t0, later],
    ["right", later, later + 3_600_000],
  ]) {
    const owner = path.join(w.root, host)
    ensureIdentity(owner)
    const config = { host, peers: [{ host: "peer", publicKey: peer.publicKey }], delivery: { queue: w.queue, receivers: [w.route("reply")] } }
    const before = w.actions()
    await pollKeepers({ config, now, clock: () => now, endings: [], heartbeatDir: w.root, identity: loadIdentity(owner),
      read: () => signHeartbeat({ host: "peer", identity: peer, now: at }) })
    changes.push(w.actions() - before)
  }
  t.diagnostic(`Stale, same time fresh, still stale, newer fresh, delayed stale, newer stale: ${changes.join(",")}`)
  assert.deepEqual(changes, [1, 0, 0, 0, 0, 1])
  assert.ok(JSON.parse(readFileSync(w.queue)).entries.length <= 1)
  const invalid = JSON.parse(readFileSync(w.queue))
  invalid.beats = { peer: "missing" }
  writeFileSync(w.queue, JSON.stringify(invalid))
  await assert.rejects(w.send([], [w.route("reply")]), /invalid version/u)
})

test("R2046-4: ambiguous or incomplete ledger scope never credits either card or rearms a resolved attribution", { timeout: 45_000 }, async t => {
  const w = await world(t)
  const a = path.join(w.root, "alpha")
  const b = path.join(w.root, "beta")
  snapshot(a, "")
  snapshot(b, "")
  const wait = [{ card: "work/x", at: "2026-12-24T10:00:00Z", ending: { kind: "waiting", on: "review", expires: "2026-12-24T12:00:00Z" } }]
  await keeper(w, "one", [a], ["alpha"], wait)
  await keeper(w, "two", [b], ["beta"], wait)
  assert.equal(w.actions(), 2)
  const ambiguous = await keeper(w, "one", [a, b], ["alpha", "beta"], wait)
  assert.equal(ambiguous.findings.find(f => f.kind === "wait_expired").diagnosticOnly, true)
  const incomplete = await keeper(w, "one", [a, path.join(w.root, "missing")], ["alpha", "missing"], wait)
  assert.equal(incomplete.findings.find(f => f.kind === "wait_expired").diagnosticOnly, true)
  await keeper(w, "one", [a], ["alpha"], wait)
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM receipts WHERE message LIKE 'wait_expired%'").get().n, 2)
})

test("R2046-3: dirty and non-Git sources hold only their own work until history can prove a current snapshot", { timeout: 40_000 }, async t => {
  const w = await world(t)
  const a = path.join(w.root, "alpha")
  const b = path.join(w.root, "beta")
  snapshot(a, "verify")
  mkdirSync(b)
  writeFileSync(path.join(a, "work/x/task.md"), "---\nstatus: active\n---\n\n**Next step:** draft\n")
  const held = await keeper(w, "one", [a, b], ["alpha", "beta"])
  assert.equal(w.actions(), 0)
  assert.match(held.errors[0].error, /alpha, beta/u)
  snapshot(a, "ship")
  await keeper(w, "one", [a, b], ["alpha", "beta"])
  assert.equal(w.actions(), 1)
  const invalid = JSON.parse(readFileSync(w.queue))
  invalid.heads = { scope: "not-a-commit" }
  writeFileSync(w.queue, JSON.stringify(invalid))
  await assert.rejects(w.send([], [w.route("reply")]), /invalid version/u)
})

test("R2046-5: a different root going partial cannot duplicate a ready card or hide its later recurrence", { timeout: 55_000 }, async t => {
  const w = await world(t)
  const a = path.join(w.root, "alpha")
  const b = path.join(w.root, "beta")
  snapshot(a, "work")
  snapshot(b, "", "other")
  const run = async () => {
    await keeper(w, "observer", [a, b], ["alpha", "beta"], [{ card: "work/x", ending: { kind: "no_ready_work" } }])
    return w.db.prepare("SELECT COUNT(*) AS n FROM receipts WHERE message LIKE '%alpha/work/x%'").get().n
  }
  const counts = [await run()]
  snapshot(b, "x".repeat(66 * 1024), "other")
  counts.push(await run())
  snapshot(a, "")
  counts.push(await run())
  snapshot(a, "work")
  counts.push(await run())
  snapshot(b, "", "other")
  counts.push(await run())
  t.diagnostic(`Unrelated partial root: card actions ${counts.join(",")}`)
  assert.deepEqual(counts, [1, 1, 1, 2, 2])
})

test("R2046-6: rejected launch and a receiver ignoring termination both fail over by the original key", { timeout: 40_000 }, async t => {
  const w = await world(t)
  const file = path.join(w.root, "receiver.pid")
  const result = await w.send([wait(1)], [w.route("hang", file), [process.execPath, "\0"], w.route("reply")])
  const pid = Number(readFileSync(file, "utf8"))
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
  assert.equal(w.actions(), 1)
  assert.equal(result.delivery.handled, 1)
  assert.equal(w.attempts().length, 2)
  assert.equal(new Set(w.attempts()).size, 1)
  t.diagnostic(`Unresponsive receiver PID ${pid} exited, ${w.attempts().length} attempts and ${w.actions()} effect`)
})

test("two independent keeper CLIs, a missing first receiver and a lost reply cause one committed action per finding", { timeout: 60_000 }, async (t) => {
  const { host, actions, attempts, queue, empty, db } = await world(t)
  const a = host("left")
  const b = host("right")
  a.card("one", "build")
  b.follow(a)
  for (const h of [a, b]) {
    h.configure("lost")
    const preview = await h.run("check")
    assert.deepEqual(preview.findings.map(f => f.kind), ["unattended_work"])
  }
  assert.equal(readFileSync(queue, "utf8"), empty)
  assert.equal(actions(), 0)
  const polls = await Promise.all([a.run("poll"), b.run("poll")])
  assert.equal(actions(), 1, "the surviving receiver committed the shared finding exactly once")
  assert.equal(attempts().length, 2)
  assert.equal(new Set(attempts()).size, 1)
  for (const poll of polls) {
    assert.deepEqual(poll.wakes, [])
    assert.equal(poll.delivery.pending, 1)
    assert.equal(poll.delivery.handled, 0)
    assert.equal(poll.delivery.receiversTried, 2)
    assert.match(poll.errors[0].error, /retry/iu)
  }
  t.diagnostic(`Racing polls, replies lost: ${JSON.stringify(polls.map(p => p.delivery))}; actions=${actions()}`)
  assert.equal(existsSync(path.join(a.home, "keepers-state.json")), false)
  assert.equal((await a.run("ack", "--wake", attempts()[0])).changed, false)
  b.configure("reply")
  b.card("two", "check")
  const recovered = await b.run("poll")
  assert.equal(recovered.delivery.handled, 2)
  assert.equal(recovered.delivery.pending, 0)
  assert.equal(actions(), 2)
  assert.equal(new Set(attempts()).size, 2)
  t.diagnostic(`Restart with overlapping work: ${JSON.stringify(recovered.delivery)}; actions=${actions()}`)
  assert.equal((await a.run("poll")).delivery.receiversTried, 0)
  b.card("one", "ship")
  assert.equal((await b.run("poll")).delivery.handled, 1)
  assert.equal(actions(), 3, "a changed Next step on the same card is new work")
  a.follow(b)
  assert.equal((await a.run("poll")).delivery.receiversTried, 0)
  assert.equal(actions(), 3)
  t.diagnostic(`Changed work, then a quiet peer: actions=${actions()}`)
  b.card("one", "")
  await b.run("poll")
  b.card("one", "ship")
  assert.equal((await b.run("poll")).delivery.handled, 1, "a vanished observer cannot hold a recurrence closed")
  assert.equal(actions(), 4)
  assert.equal((await a.run("poll")).delivery.receiversTried, 0)
  assert.match(db.prepare("SELECT message FROM receipts ORDER BY rowid").get().message, /team.*work\/one/u)
  assert.equal(db.prepare("SELECT COUNT(DISTINCT revision) AS n FROM receipts WHERE message LIKE '%work/one%'").get().n, 2)
})

const wait = n => ({ kind: "wait_expired", card: `work/${n}`, blocks: "release", why: "the review expired" })

test("a partial receipt only removes those keys, rotates the backlog and preserves unhandled work through a clear", { timeout: 30_000 }, async t => {
  const { actions, send, route, db } = await world(t)
  const waits = Array.from({ length: 23 }, (_, n) => wait(n))
  const first = await send(waits, [route("partial"), route("reply"), route("lost")])
  assert.deepEqual(first.delivery, { receiversTried: 2, handled: 20, pending: 3 })
  assert.deepEqual(first.errors, [])
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM calls").get().count, 20, "second route only gets the unconfirmed remainder")
  assert.equal(actions(), 20)
  const tail = await send([], [route("reply")])
  assert.deepEqual(tail.delivery, { receiversTried: 1, handled: 3, pending: 0 })
  assert.equal(actions(), 23)
  assert.equal((await send([wait(0)], [route("reply")])).delivery.handled, 1)
  assert.equal(actions(), 24, "a later recurrence after a full clear is new work")
})

test("a late receipt cannot acknowledge the next occurrence; partial reads cannot rearm it", { timeout: 30_000 }, async t => {
  const { actions, attempts, send, route } = await world(t)
  await send([wait(1)], [route("reply")])
  await send([], [route("reply")], { inputs: { sources: [{ state: "partial" }] } })
  assert.equal((await send([wait(1)], [route("reply")])).delivery.receiversTried, 0)
  await send([], [route("reply")])
  const stale = await send([wait(1)], [route("stale", attempts()[0])])
  assert.deepEqual(stale.delivery, { receiversTried: 1, handled: 0, pending: 1 })
  assert.equal((await send([wait(1)], [route("reply")])).delivery.handled, 1)
  assert.equal(actions(), 2)
  assert.equal(attempts()[1], attempts()[2])
  assert.notEqual(attempts()[0], attempts()[1])
})

test("distinct waiting conditions on the same card stay distinct even when the text and batch order change", async t => {
  const { actions, send, route } = await world(t)
  const a = { ...wait(1), condition: { id: "run-a", verified: true } }
  const b = { ...wait(1), condition: { id: "run-b", verified: true } }
  await send([a, b], [route("reply")])
  await send([b, { ...a, why: "the same review still needs a response" }], [route("reply")])
  assert.equal(actions(), 2)
})

test("only a receiver sharing the queue's idempotent store gets findings; no raw tokens or commands reach the queue", { timeout: 30_000 }, async t => {
  const { actions, queue, send, route } = await world(t)
  const finding = { kind: "input_partial", id: "input_partial|/private", why: "synthetic address 192.0.2.42", attempt: { command: ["private-command"] } }
  const refused = await send([finding], [route("unsafe"), route("invalid"), route("different")])
  assert.equal(actions(), 0)
  assert.equal(refused.delivery.pending, 1)
  assert.doesNotMatch(readFileSync(queue, "utf8"), /192\.0\.2\.42|private-command|\/private/u)
  await assert.rejects(send([finding], [route("replaced")]), error => error.shape.code === "keepers-queue-replaced")
  assert.equal(actions(), 1)
  assert.equal(JSON.parse(readFileSync(queue)).entries[0].message.includes("redacted"), true)
})

test("a missing, malformed or linked queue cannot act or silently start over", { timeout: 15_000 }, async t => {
  const { actions, queue, send, route, host } = await world(t)
  const h = host("missing")
  h.card("one", "check")
  const file = path.join(h.home, "keepers.json")
  writeFileSync(file, JSON.stringify({ host: "missing", delivery: { queue: `${queue}.absent`, receivers: [route("reply")] } }))
  await assert.rejects(h.run("poll"), /Restore the shared folder/u)
  assert.equal(existsSync(`${queue}.absent`), false)
  for (const text of ["{", "{}", '{"version":1,"store":"team","entries":[{}]}', '{"version":1,"store":"team","entries":[],"settled":["broken"]}']) {
    writeFileSync(queue, text)
    await assert.rejects(send([wait(1)], [route("reply")]), /queue/iu)
    assert.equal(readFileSync(queue, "utf8"), text)
  }
  linkSync(queue, `${queue}.link`)
  await assert.rejects(send([wait(1)], [route("reply")]), error => error.shape.code === "keepers-queue-path")
  assert.equal(actions(), 0)
})

test("a partial card in a reconciliation preview reports the unreadable work without queuing or dispatching", { timeout: 30_000 }, async t => {
  const { queue, empty, host, actions } = await world(t)
  const h = host("preview")
  h.card("oversize", "x".repeat(65 * 1024))
  h.configure("reply")
  const file = path.join(h.home, "keepers.json")
  const config = JSON.parse(readFileSync(file))
  config.reconcile = { mode: "observe", routes: [["unused"]] }
  writeFileSync(file, JSON.stringify(config))
  const preview = await h.run("check")
  assert.match(preview.status.join("\n"), /reconciliation cannot bind its full revision/u)
  assert.equal(preview.reconciliation.counts.card_unverified, 1)
  assert.equal(readFileSync(queue, "utf8"), empty)
  assert.equal(actions(), 0)
})

test("delivery requires a named host, unambiguous desk identities and bounded receiver commands, never a second wake", async t => {
  const { queue, route } = await world(t)
  const file = path.join(path.dirname(queue), "keepers.json")
  const delivery = { queue, receivers: [route("reply")] }
  const read = options => {
    writeFileSync(file, JSON.stringify({ host: "one", delivery, ...options }))
    return readKeeperConfig(file)
  }
  assert.deepEqual(read({}).delivery, delivery)
  for (const options of [
    { host: null }, { session: "owner" }, { delivery: null }, { delivery: { ...delivery, queue: "relative" } },
    { desks: [queue] }, { desks: [queue, queue], delivery: { ...delivery, deskIds: ["a", "a"] } },
    { desks: [queue, queue], delivery: { ...delivery, deskIds: ["a", "b"] } },
    ...[null, [], [[]], [["relative"]], [[process.execPath, ""]], Array(5).fill(route("reply"))].map(receivers => ({ delivery: { ...delivery, receivers } })),
  ]) assert.throws(() => read(options), error => /delivery/u.test(error.keepersConfigInvalid))
})
