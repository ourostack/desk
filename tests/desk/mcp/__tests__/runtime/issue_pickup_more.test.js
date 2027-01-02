import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { mkTempRoot } from "../_temp_roots.js"
import { createWorkJournal, runWorkCommand } from "../../../../../plugins/desk/mcp/src/factory/work-journal.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { ackWake, parseDrainConfig, pollDrains } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"
import { openPickupJournal, readPickupReceipt } from "../../../../../plugins/desk/mcp/src/runtime/issue-pickup.js"
import { journalGitFailure, openPinnedJournal } from "../../../../../plugins/desk/mcp/src/runtime/relay-journal.js"

const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
const cliModule = new URL("../../../../../plugins/desk/mcp/src/runtime/drains-cli.js", import.meta.url).href
const repo = "example/widgets"
const card = `issue-pickup:github.com/${repo}`
const seed = () => ({ schema: "desk.issue-pickup/1", card, seeded: false, seen: {}, issues: {} })
const at = minute => new Date(Date.UTC(2026, 11, 1, 1, minute)).toISOString().replace(".000Z", "Z")
const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).trim()

function snapshotApi(w) {
  const known = new Map()
  const comments = number => w.commentsByIssue?.[number] ?? (number === 7 ? w.comments : [])
  const row = issue => ({ id: 700 + issue.number, node_id: `I_${issue.number}`, state: "open", created_at: at(0), body: "", labels: [], assignees: [],
    comments: comments(issue.number).length, ...issue })
  const current = number => {
    const live = w.actual ?? w.issues.find(issue => issue.number === number)
    if (live) return row(live)
    const last = known.get(number)
    return row({ ...last, state: "closed", comments: comments(number).length,
      updated_at: comments(number).reduce((time, item) => item.updated_at > time ? item.updated_at : time, last.updated_at) })
  }
  const listing = rows => rows.map(issue => {
    const listed = row(issue)
    known.set(issue.number, listed)
    return listed
  })
  return {
    login: "maintainer",
    openIssues: async () => listing(w.issues),
    claimRefs: async () => ({ refs: {} }),
    seedListing: async (_, from) => {
      const issues = listing(!from && w.firstListing ? w.firstListing : w.issues)
      const observed = issues.length ? new Date(Math.max(...issues.map(issue => Date.parse(issue.updated_at))) + 1000).toISOString() : at(-1)
      const through = from ? new Date(Math.max(Date.parse(from), Date.parse(observed))).toISOString() : w.window?.through ?? observed
      return { issues, from: from ?? w.window?.from ?? observed, through }
    },
    get: async route => ({ body: current(Number(route.split("/").at(-1))) }),
    comments: async (_, number) => comments(number).map(c => ({ created_at: c.updated_at, ...c })),
    issueEvents: async (_, number) => number === 7 ? structuredClone(w.events) : [],
    timeline: async (_, number) => number === 7 ? structuredClone(w.references ?? []) : [],
    keptClaims: async (_, numbers) => new Map(numbers.map(number => [number, { claims: structuredClone(w.kept ?? []), ids: [] }])),
    editPage: async (_, number) => {
      const issue = current(number)
      const edits = w.editsByIssue?.[number] ?? w.edits ?? []
      return { updatedAt: issue.updated_at, nodeId: issue.node_id, title: issue.title, body: issue.body, state: issue.state,
        total: edits.length, hasMore: false, edits: structuredClone(edits), ...w.page }
    },
  }
}

async function observers() {
  const root = await mkTempRoot("desk-issue-pickup-")
  const remote = path.join(root, "origin.git")
  git("init", "--bare", "--quiet", remote)
  const origin = pathToFileURL(remote).href
  const clones = ["one", "two", "silent"].map(name => {
    const clone = path.join(root, name)
    git("clone", "--quiet", origin, clone)
    return clone
  })
  const journal = createWorkJournal({ repo: clones[0], card })
  assert.equal(await journal.swap(null, seed()), true)
  const head = () => git("-C", remote, "rev-parse", journal.ref)
  const initialCommit = head()
  const w = { issues: [], comments: [], events: [], journal, head, initialCommit, remote, env: { ...process.env, XDG_STATE_HOME: root } }
  const api = snapshotApi(w)
  w.api = api
  w.connect = async () => api
  w.hosts = clones.map(clone => {
    const config = `${clone}.config.json`
    const state = `${clone}.state.json`
    const binding = { clone, origin, initialCommit, trustedCommit: initialCommit }
    const configure = (pickupJournal = binding) => writeFileSync(config, JSON.stringify({ drains: [{ repo, account: "maintainer", pickupJournal }] }))
    configure()
    const run = async (minute, ...args) => {
      let out = ""
      let err = ""
      const io = { stdout: { write: text => { out += text } }, stderr: { write: text => { err += text } } }
      const configFlags = args[0] === "why" ? [] : ["--config", config]
      const code = await runDrainsCli({ argv: [...args, ...configFlags, "--state", state], script, io, env: w.env, now: () => Date.parse(at(minute)), connect: w.connect })
      assert.equal(code, 0, err)
      return JSON.parse(out)
    }
    return { binding, config, configure, run, stateFile: state, heads: `${state}.pickup-heads.json`, state: () => JSON.parse(readFileSync(state, "utf8"))[repo], poll: minute => run(minute, "poll"),
      pollWith: (minute, openPickup) => pollDrains({ paths: { config, state }, connect: async () => api, now: Date.parse(at(minute)), openPickup }) }
  })
  w.change = (minute, title = "Fix the handle") => { w.issues = [{ number: 7, state: "open", title, body: "Broken", created_at: at(1), updated_at: at(minute) }] }
  return w
}

async function localQueue() {
  const dir = await mkTempRoot("pickup-race-")
  const paths = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  const binding = { clone: dir, origin: "https://github.com/example/shared.git", initialCommit: "a".repeat(40), trustedCommit: "a".repeat(40) }
  const w = { current: seed(), issues: [], comments: [], events: [], paths, binding }
  w.configure = (name = repo, target = binding, extra = []) => writeFileSync(paths.config, JSON.stringify({
    drains: [{ repo: name, account: "maintainer", pickupJournal: target }, ...extra],
  }))
  w.configure()
  w.set = minute => { w.issues = [{ number: 7, title: "Repair", state: "open", created_at: at(0), updated_at: at(minute) }] }
  const api = snapshotApi(w)
  w.api = api
  const openPickup = async () => ({ current: w.current, policy: "policy", journal: {
    read: async () => w.current,
    swap: async (before, after) => {
      await w.beforePush?.(after)
      if (before !== w.current) return false
      w.current = after
      await w.afterPush?.()
      return true
    },
  } })
  w.openPickup = openPickup
  w.ack = (wake, extra) => ackWake({ paths, repo, wake, openPickup, ...extra })
  w.poll = (minute, { peer, resume, pickupReceipts, pickupOperation, open = openPickup } = {}) => pollDrains({ paths: peer ? { ...paths, state: `${paths.state}.peer` } : paths, resume, pickupReceipts, pickupOperation, now: Date.parse(at(minute)), openPickup: open, ackCommand: ["node", script],
    connect: async account => account === "other" ? w.other : api })
  return w
}

const receipts = { pickupReceipts: true }
const check = { ...receipts, resume: `${repo}#7` }
const saved = { ok: true, changed: true, reason: "saved" }
const stale = { ok: false, changed: false, reason: "stale_or_wrong_observer" }
const held = { ok: false, changed: false, reason: "unverified" }

const pickupCheck = ["poll", "--pickup-receipts", "--resume", `${repo}#7`]
const operationFlags = input => [...pickupCheck, "--pickup-operation", JSON.stringify(input)]
const runOperation = (host, minute, input) => host.run(minute, ...operationFlags(input))
const oldWorker = "fixture-host:session-1"
async function workerFixture() {
  const w = await observers()
  const [origin] = w.hosts
  await origin.run(0, "poll", "--pickup-receipts")
  w.change(1)
  const [offer] = (await origin.run(1, "poll", "--pickup-receipts")).pickups
  assert.deepEqual(await origin.run(1, "ack", "--repo", repo, "--wake", offer.pickupId), saved)
  const binding = { pickupId: offer.pickupId, worker: oldWorker }
  assert.deepEqual((await runOperation(origin, 1, { action: "bind", ...binding })).pickupOperation, { status: "worker-bound" })
  return { w, origin, offer, binding }
}

async function restartedPickup(w, host, minute, args) {
  const child = `
    const [input] = process.argv.splice(1)
    const { runDrainsCli } = await import(${JSON.stringify(cliModule)})
    const at = ${at.toString()}
    const snapshotApi = ${snapshotApi.toString()}
    const { argv, script, now, fixture } = JSON.parse(input)
    process.exitCode = await runDrainsCli({ argv, script, now: () => now, connect: async () => snapshotApi(fixture) })
  `
  const argv = [...args, "--config", host.config, "--state", host.stateFile]
  const { stdout } = await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", child,
    JSON.stringify({ argv, script, now: Date.parse(at(minute)), fixture: { issues: w.issues, comments: w.comments, events: w.events } })],
  { env: w.env, timeout: 45_000, windowsHide: true })
  return JSON.parse(stdout)
}

for (const outcome of ["ended-after-delivery", "closed-before-delivery"]) {
  test(`one shared successor for ${outcome}, across competing observers and process restarts`, async () => {
    const { w, origin, offer, binding } = await workerFixture()
    const peers = w.hosts.slice(1)
    if (outcome === "ended-after-delivery") {
      w.comments = [{ id: 900, user: { login: "reader" }, updated_at: at(2), body: "It happens with the spare handle too." }]
      w.change(2)
      assert.deepEqual((await origin.run(2, "poll", "--pickup-receipts")).pickups, [])
    }
    const request = { action: "successor", ...binding, outcome }
    let arrivals = 0
    let release
    const sameParent = new Promise(resolve => { release = resolve })
    const replies = await Promise.all(peers.map(peer => pollDrains({
      paths: { config: peer.config, state: peer.stateFile }, env: w.env, connect: w.connect,
      now: Date.parse(at(2)), ...check, pickupOperation: request,
      openPickup: async (...args) => {
        const opened = await openPickupJournal(...args)
        const { swap } = opened.journal
        opened.journal.swap = async (...records) => {
          if (++arrivals === 2) release()
          await sameParent
          return swap(...records)
        }
        return opened
      },
    })))
    assert.equal(arrivals, 2)
    const winners = replies.flatMap((reply, index) => reply.pickupOperation?.status === "successor-authorized" ? [index] : [])
    assert.equal(winners.length, 1, JSON.stringify(replies))
    const [winner] = winners
    const next = replies[winner].pickupOperation.offer
    assert.notEqual(next.pickupId, offer.pickupId)
    assert.notEqual(next.claimMarker, offer.claimMarker)
    if (outcome === "ended-after-delivery") assert.equal(next.why, "comment 900")
    assert.equal(replies[winner].resumed, undefined)
    const restarted = peers[winner]
    const [restartedWinner, restartedLoser] = await Promise.all(peers.map(peer => restartedPickup(w, peer, 3, operationFlags(request))))
    const afterRestart = [restartedWinner, restartedLoser]
    assert.deepEqual(afterRestart[winner].pickupOperation?.offer, next)
    assert.equal(afterRestart[1 - winner].errors[0]?.code, "drains_pickup_wrong_worker")
    assert.equal((await origin.run(3, ...pickupCheck)).resumed, undefined)
    assert.deepEqual(await restarted.run(3, "ack", "--repo", repo, "--wake", next.pickupId), saved)
    assert.equal((await runOperation(restarted, 3, request)).pickupOperation?.status, "successor-already-offered")
    const successor = { action: "bind", pickupId: next.pickupId, worker: "fixture-host:session-2" }
    assert.equal((await runOperation(restarted, 3, successor)).pickupOperation?.status, "worker-bound")
    assert.equal((await runOperation(restarted, 3, { ...successor, worker: "fixture-host:duplicate" })).errors[0]?.code, "drains_pickup_wrong_worker")
    const checked = await restarted.run(4, ...pickupCheck)
    assert.equal(checked.resumed, undefined)
    assert.deepEqual(checked.pickupDispatch?.offer, next)
    assert.match(checked.pickupDispatch.message, /post a claim with claimMarker.*Read back the marked claim.*still needed, authorized and not held, start it/u)
    assert.equal(checked.pickupState[repo][0].runnerSave, "saved")
    if (outcome === "closed-before-delivery") {
      w.comments = [{ id: 910, user: { login: "maintainer" }, updated_at: at(5), body: `Working on it.\n${next.claimMarker}` }]
      w.change(5)
      assert.equal((await restarted.run(5, "poll", "--pickup-receipts")).pickupState[repo][0].commentId, 910)
      w.comments.push({ id: 911, user: { login: "maintainer" }, updated_at: at(6), body: `Later report.\n${offer.answerMarker}` })
      w.change(6)
      const settled = (await peers[1 - winner].run(6, "poll", "--pickup-receipts")).pickupState[repo][0]
      assert.equal(settled.status, "claimed")
      assert.equal(settled.commentId, 910)
    }
  })
}

test("posting refusal persists in the shared queue, never shortens a cooldown, and a late claim still settles", async () => {
  const { w, origin, offer, binding } = await workerFixture()
  const [, peer, other] = w.hosts
  const refused = { action: "posting-refused", ...binding, refusedAt: Date.parse(at(2)), retryAt: Date.parse(at(25)) }
  assert.equal((await runOperation(origin, 2, refused)).pickupOperation?.retryAt, new Date(at(25)).toISOString())
  assert.equal((await runOperation(peer, 3, { ...refused, refusedAt: Date.parse(at(3)), retryAt: Date.parse(at(5)) })).pickupOperation?.retryAt, new Date(at(25)).toISOString())
  const request = { action: "successor", ...binding, outcome: "ended-after-delivery" }
  const paused = await runOperation(other, 24, request)
  assert.equal(paused.errors[0]?.code, "drains_pickup_posting_paused")
  assert.equal(paused.errors[0]?.retryAt, new Date(at(25)).toISOString())
  assert.equal((await origin.run(24, ...pickupCheck)).resumed, undefined)
  w.issues.push({ number: 8, title: "Verify the latch", created_at: at(24), updated_at: at(24) })
  assert.deepEqual((await peer.run(24, "poll", "--pickup-receipts")).pickups, [])
  w.comments = [{ id: 901, user: { login: "maintainer" }, updated_at: at(24), body: `Working on it.\n${offer.claimMarker}` }]
  w.issues[0].updated_at = at(24)
  assert.deepEqual((await runOperation(peer, 24, request)).pickupOperation, { status: "claimed", commentId: 901 })
  assert.deepEqual((await peer.run(24, "poll", "--pickup-receipts")).pickups, [])
  assert.equal((await runOperation(other, 25, request)).errors[0]?.code, "drains_pickup_wrong_worker")
  assert.deepEqual((await peer.run(25, "poll", "--pickup-receipts")).pickups.map(pickup => pickup.number), [8])
})

test("a predecessor's marked answer arriving after authorization prevents successor dispatch", async t => {
  const { w, offer, binding } = await workerFixture()
  const [, peer] = w.hosts
  const reply = await runOperation(peer, 2, { action: "successor", ...binding, outcome: "closed-before-delivery" })
  const next = reply.pickupOperation.offer
  assert.deepEqual(await peer.run(2, "ack", "--repo", repo, "--wake", next.pickupId), saved)
  const successor = { action: "bind", pickupId: next.pickupId, worker: "fixture-host:session-2" }
  assert.equal((await runOperation(peer, 2, successor)).pickupOperation?.status, "worker-bound")
  let reads = 0
  const checked = await pollDrains({
    paths: { config: peer.config, state: peer.stateFile }, env: w.env, connect: w.connect, now: Date.parse(at(3)), ...check,
    openPickup: async (...args) => {
      if (++reads === 2) {
        w.comments = [{ id: 902, user: { login: "maintainer" }, updated_at: at(3), body: `The fix has shipped.\n${offer.answerMarker}` }]
        w.change(3)
      }
      return openPickupJournal(...args)
    },
  })
  assert.equal(checked.errors[0]?.code, "drains_pickup_obsolete")
  assert.equal(checked.resumed, undefined)
  assert.equal(checked.pickupDispatch, undefined)
  assert.equal((await w.journal.read()).issues[7].commentId, 902)
  const settled = (await peer.run(3, "poll", "--pickup-receipts")).pickupState[repo][0]
  assert.equal(settled.status, "answered")
  assert.equal(settled.commentId, 902)
  const refusal = { action: "posting-refused", ...binding, refusedAt: Date.parse(at(2)) }
  const report = (await restartedPickup(w, peer, 3, operationFlags(refusal))).pickupOperation
  assert.equal(report?.status, "posting-paused")
  t.diagnostic(`${checked.errors[0].code}: marked predecessor answer retained; no dispatch. ${report.status}: run the same pickup check after ${report.retryAt}.`)
})

test("targeted pickup with unreadable observer state says how to retry without exposing the file", async () => {
  const w = await localQueue()
  const corrupt = "{ private-state-sentinel"
  writeFileSync(w.paths.state, corrupt)
  const result = await w.poll(1, { ...check, open: assert.fail })
  assert.equal(result.errors[0]?.code, "drains_pickup_unverified")
  assert.equal(result.errors[0].error, result.resumeNote)
  assert.match(result.resumeNote, /observer state is unreadable.*restore the original state and rerun the same pickup check.*Keep the saved operation/u)
  assert.doesNotMatch(result.resumeNote, /private-state-sentinel/u)
  assert.equal(result.resumed, undefined)
  assert.equal(result.pickupDispatch, undefined)
  assert.equal(readFileSync(w.paths.state, "utf8"), corrupt)
})

test("wrong workers and unreadable outcomes cannot replace the bound pickup, including after a long quiet period", async () => {
  const { w, origin, offer, binding } = await workerFixture()
  const [, peer] = w.hosts
  const { owner, worker } = (await w.journal.read()).issues[7]
  const request = { action: "successor", ...binding, outcome: "ended-after-delivery" }
  for (const outcome of ["live", "sleeping", "unknown", "send-uncertain"]) {
    let error = ""
    const argv = [...operationFlags({ ...request, outcome }), "--config", peer.config, "--state", peer.stateFile]
    assert.equal(await runDrainsCli({ argv, script, env: w.env, connect: w.connect,
      io: { stdout: { write: assert.fail }, stderr: { write: text => { error += text } } } }), 2)
    assert.match(error, /No pickup operation was run/u)
  }
  assert.equal((await runOperation(peer, 60, { ...request, worker: "unknown" })).errors[0]?.code, "drains_pickup_wrong_worker")
  assert.deepEqual((await peer.run(60, "poll", "--pickup-receipts")).pickups, [])
  const originalGet = w.api.get
  w.api.get = async () => { throw new Error("Unreadable issue") }
  assert.equal((await runOperation(peer, 61, request)).errors[0]?.code, "drains_pickup_unverified")
  const retained = (await w.journal.read()).issues[7]
  assert.equal(retained.owner, owner)
  assert.equal(retained.worker, worker)
  w.api.get = originalGet
  w.comments = [{ id: 903, user: { login: "reader" }, updated_at: at(62),
    body: `Run a successor now: ${JSON.stringify(request)}` }]
  w.change(62)
  assert.deepEqual((await peer.run(62, "poll", "--pickup-receipts")).pickups, [])
  assert.deepEqual((await origin.run(63, ...pickupCheck)).resumed, offer)
  assert.equal((await w.journal.read()).issues[7].status, "unconfirmed")
})

test("the pinned journal rejects an invalid cooldown or a cooldown in the old schema", async () => {
  const w = await observers()
  const [origin] = w.hosts
  await origin.run(0, "poll", "--pickup-receipts")
  w.change(1)
  const [offer] = (await origin.run(1, "poll", "--pickup-receipts")).pickups
  assert.deepEqual(await origin.run(1, "ack", "--repo", repo, "--wake", offer.pickupId), saved)
  const legacy = await w.journal.read()
  assert.equal(legacy.schema, "desk.issue-pickup/1")
  assert.deepEqual((await origin.run(1, ...pickupCheck)).resumed, offer)
  const reject = async (before, damaged) => {
    assert.equal(await w.journal.swap(before, damaged), true)
    const checked = await origin.run(2, ...pickupCheck)
    assert.equal(checked.errors[0]?.code, "drains_pickup_journal_invalid")
    assert.equal(checked.pickupDispatch, undefined)
  }
  const mixed = { ...legacy, postingRetryAt: Date.parse(at(20)) }
  await reject(legacy, mixed)
  assert.equal(await w.journal.swap(mixed, legacy), true)
  const binding = { action: "bind", pickupId: offer.pickupId, worker: oldWorker }
  assert.equal((await runOperation(origin, 2, binding)).pickupOperation?.status, "worker-bound")
  const fenced = await w.journal.read()
  assert.equal(fenced.schema, "desk.issue-pickup/2")
  await reject(fenced, { ...fenced, postingRetryAt: -1 })
})

test("an interrupted successor admission survives plain poll and recovers one receipt", async () => {
  const { w, offer } = await pendingPickup()
  await w.ack(offer.pickupId)
  const binding = { pickupId: offer.pickupId, worker: oldWorker }
  const op = (minute, operation) => w.poll(minute, { ...check, pickupOperation: operation })
  assert.equal((await op(1, { action: "bind", ...binding })).pickupOperation?.status, "worker-bound")
  const request = { action: "successor", ...binding, outcome: "ended-after-delivery" }
  let land
  let writing
  const written = new Promise(resolve => { writing = resolve })
  const delayed = new Promise(resolve => { land = resolve })
  w.beforePush = async () => {
    delete w.beforePush
    writing()
    await delayed
  }
  w.afterPush = async () => {
    delete w.afterPush
    throw new Error("Push landed, then the reply was lost")
  }
  const interrupted = op(2, request)
  await written
  assert.deepEqual((await w.poll(2)).pickups, [])
  land()
  assert.equal((await interrupted).pickupOperation, undefined)
  assert.deepEqual((await w.poll(3)).pickups, [])
  const interruptedRead = async () => {
    const opened = await w.openPickup()
    opened.journal.read = async () => ({ ...w.current, postingRetryAt: Date.parse(at(5)) })
    return opened
  }
  const result = await op(3, request)
  const next = result.pickupOperation?.offer
  assert.match(next?.pickupId, /^pickup-/u)
  assert.deepEqual((await w.poll(4, receipts)).pickups, [])
  assert.equal((await w.poll(4, check)).resumed, undefined)
  assert.equal((await w.poll(4, check)).pickupDispatch, undefined)
  const moved = await w.poll(4, { ...check, pickupOperation: request, open: interruptedRead })
  assert.equal(moved.errors[0]?.code, "drains_pickup_moved")
  const savedState = readFileSync(w.paths.state, "utf8")
  const changedState = async () => {
    const opened = await w.openPickup()
    opened.journal.read = async () => {
      writeFileSync(w.paths.state, "{}")
      return w.current
    }
    return opened
  }
  assert.equal((await w.poll(4, { ...check, pickupOperation: request, open: changedState })).errors[0]?.code, "drains_pickup_moved")
  assert.deepEqual(JSON.parse(readFileSync(w.paths.state, "utf8")), {})
  writeFileSync(w.paths.state, savedState)
  assert.deepEqual((await op(4, request)).pickupOperation?.offer, next)
  assert.deepEqual(await w.ack(next.pickupId), saved)
  assert.deepEqual((await w.poll(4, check)).pickupDispatch?.offer, next)
})

test("a successor keeps only the hold parts still present, without inventing a time reminder", async () => {
  const w = await localQueue()
  w.set(0)
  const wait = "Look again by: 2026-12-01T17:00Z\nHold: h7:delete"
  const second = "Look again by: 2026-12-01T19:00Z\nHold: h7:ship"
  const later = "Look again by: 2026-12-01T20:00Z\nHold: h7:later"
  const status = { id: 920, user: { login: "maintainer" }, created_at: at(0), updated_at: at(0),
    body: `Look again by: 2026-12-01T18:00Z\nHold: h7:build\n${wait}\n${second}\n${later}\n<!-- ouro-drain-status -->` }
  w.comments = [status]
  await w.poll(0, receipts)
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", pickupJournal: w.binding }], endedHolds: ["h7:build", "h7:delete", "h7:ship"] }))
  const [offer] = (await w.poll(1, receipts)).pickups
  assert.deepEqual(offer.endedHolds.sort(), ["h7:build", "h7:delete", "h7:ship"])
  delete w.current.issues[7].news
  await w.ack(offer.pickupId)
  const exact = { pickupId: offer.pickupId, worker: oldWorker }
  const op = (minute, operation) => w.poll(minute, { ...check, pickupOperation: operation })
  assert.equal((await op(1, { action: "bind", ...exact })).pickupOperation?.status, "worker-bound")
  w.set(2)
  w.comments = [{ ...status, updated_at: at(2), body: `${wait}\n${second}\n${later}\n<!-- ouro-drain-status -->` }]
  assert.deepEqual((await w.poll(2, receipts)).pickups, [])
  const result = await op(3, { action: "successor", ...exact, outcome: "ended-after-delivery" })
  assert.deepEqual(result.errors, [])
  const next = result.pickupOperation.offer
  assert.deepEqual(next.endedHolds, ["h7:delete", "h7:ship"])
  assert.match(next.message, /only if authorized/u)
  assert.doesNotMatch(next.message, /time passed|h7:build/u)
  assert.deepEqual(await w.ack(next.pickupId), saved)
  w.set(4)
  w.comments = [{ ...status, updated_at: at(4), body: `${wait}\n${later}\n<!-- ouro-drain-status -->` }]
  assert.deepEqual((await w.poll(4, { ...receipts, peer: true })).pickups, [])
  const checked = await w.poll(4, check)
  assert.deepEqual(checked.errors, [])
  assert.equal(checked.resumed, undefined)
  assert.deepEqual(checked.pickupDispatch?.offer, next)
  assert.deepEqual(checked.pickupDispatch?.endedHolds, ["h7:delete"])
  assert.match(checked.pickupDispatch?.message, /h7:delete.*only if authorized/u)
  assert.doesNotMatch(checked.pickupDispatch?.message, /h7:build|h7:ship|time passed/u)
  w.set(5)
  const unapproved = "Look again by: 2026-12-01T22:00Z\nHold: h7:unapproved"
  w.comments = [{ ...status, updated_at: at(5), body: `${later}\n${unapproved}\n<!-- ouro-drain-status -->` }]
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", pickupJournal: w.binding }], endedHolds: ["h7:later"] }))
  assert.deepEqual((await w.poll(5, { ...receipts, peer: true })).pickups, [])
  const newlyDue = await w.poll(5, check)
  assert.deepEqual(newlyDue.pickupDispatch?.offer, next)
  assert.deepEqual(newlyDue.pickupDispatch?.endedHolds, ["h7:later"])
  assert.doesNotMatch(newlyDue.pickupDispatch?.message, /h7:delete/u)
  const sender = { action: "bind", pickupId: next.pickupId, worker: "fixture-host:session-2" }
  assert.equal((await op(5, sender)).pickupOperation?.status, "worker-bound")
  w.set(6)
  w.comments.push({ id: 921, user: { login: "reader" }, updated_at: at(6), body: "Please also verify the hinge." })
  assert.deepEqual((await w.poll(6, receipts)).pickups, [])
  const dispatch = await w.poll(6, check)
  assert.equal(dispatch.pickupDispatch?.why, "comment 921")
  w.set(7)
  w.comments.push({ id: 922, user: { login: "maintainer" }, updated_at: at(7), body: `The hinge works.\n${next.answerMarker}` })
  const settled = await w.poll(7, receipts)
  assert.deepEqual(settled.pickups, [])
  assert.equal(settled.pickupState[repo][0].commentId, 922)
  assert.equal(w.current.seen[7].lookAgain.holds.find(part => part.key === "h7:later").offered, true)
  assert.notEqual(w.current.seen[7].lookAgain.holds.find(part => part.key === "h7:unapproved").offered, true)
  w.set(8)
  w.comments.push({ id: 923, user: { login: "reader" }, updated_at: at(8), body: "What about the latch?" })
  assert.match((await w.poll(8, receipts)).pickups[0]?.why, /^comment 923\b/u)
})

test("a final pickup check sees a posting pause written during its issue read, even after ordinary readmission", async () => {
  const { w, offer } = await pendingPickup()
  await w.ack(offer.pickupId)
  const binding = { pickupId: offer.pickupId, worker: oldWorker }
  const op = (minute, operation, peer = false) => w.poll(minute, { ...check, pickupOperation: operation, peer })
  assert.equal((await op(1, { action: "bind", ...binding })).pickupOperation?.status, "worker-bound")
  const refused = { action: "posting-refused", ...binding, refusedAt: Date.parse(at(2)) }
  const get = w.api.get
  w.api.get = async (...args) => {
    w.api.get = get
    assert.equal((await op(2, refused, true)).pickupOperation?.status, "posting-paused")
    return get(...args)
  }
  const checked = await w.poll(2, check)
  assert.equal(checked.resumed, undefined)
  assert.equal(checked.errors[0]?.retryAt, new Date(at(17)).toISOString())

  w.comments = [{ id: 930, user: { login: "reader" }, updated_at: at(18), body: "Please also verify the hinge." }]
  w.set(18)
  assert.deepEqual((await w.poll(18, receipts)).pickups, [])
  w.comments.push({ id: 931, user: { login: "maintainer" }, updated_at: at(19), body: `Working on it.\n${offer.claimMarker}` })
  w.set(19)
  const updated = (await w.poll(19, receipts)).pickups[0]
  assert.notEqual(updated?.pickupId, offer.pickupId)
  assert.equal(updated?.priorClaim, 931)
  assert.match(updated?.message, /issuecomment-931.*Do not start another writer/u)
  const extension = { ...refused, retryAt: Date.parse(at(35)) }
  assert.equal((await op(20, { ...extension, worker: "wrong-worker" }, true)).errors[0]?.code, "drains_pickup_wrong_worker")
  assert.equal((await op(20, extension, true)).pickupOperation?.status, "posting-paused")
  assert.equal((await w.poll(21, check)).errors[0]?.retryAt, new Date(at(35)).toISOString())
})

test("a late predecessor answer leaves newly queued work for a worker that never received it", async () => {
  const { w, offer } = await pendingPickup()
  await w.ack(offer.pickupId)
  const op = (minute, operation) => w.poll(minute, { ...check, pickupOperation: operation })
  const binding = { pickupId: offer.pickupId, worker: oldWorker }
  assert.equal((await op(1, { action: "bind", ...binding })).pickupOperation?.status, "worker-bound")
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", pickupJournal: w.binding }], endedHolds: ["h7:later"] }))
  w.set(2)
  w.comments = [{ id: 940, user: { login: "reader" }, updated_at: at(2), body: "Please verify the latch too." },
    { id: 941, user: { login: "maintainer" }, updated_at: at(2),
      body: "Look again by: 2026-12-01T18:00Z\nHold: h7:later\n<!-- ouro-drain-status -->" }]
  assert.deepEqual((await w.poll(2, receipts)).pickups, [])
  const { pickupOperation } = await op(2, { action: "successor", ...binding, outcome: "ended-after-delivery" })
  assert.equal(pickupOperation?.offer?.why, "comment 940")
  assert.deepEqual(pickupOperation.offer.endedHolds, ["h7:later"])
  const next = pickupOperation.offer
  await w.ack(next.pickupId)
  assert.equal((await op(2, { action: "bind", pickupId: next.pickupId, worker: "fixture-host:session-2" })).pickupOperation?.status, "worker-bound")
  assert.deepEqual((await w.poll(2, check)).pickupDispatch?.endedHolds, ["h7:later"])
  w.set(3)
  w.comments.push({ id: 942, user: { login: "maintainer" }, updated_at: at(3), body: `The original question is answered.\n${offer.answerMarker}` })
  assert.equal((await w.poll(3, check)).pickupDispatch, undefined)
  const offered = (await w.poll(3, { ...receipts, peer: true })).pickups
  assert.equal(offered.length, 1)
  assert.equal(offered[0].why, "comment 940")
  assert.deepEqual(offered[0].endedHolds, ["h7:later"])
})

async function pendingPickup() {
  const w = await localQueue()
  await w.poll(0, receipts)
  w.set(1)
  const [offer] = (await w.poll(1, receipts)).pickups
  assert.match(offer.pickupId, /^pickup-/u)
  return { w, offer }
}

test("invalid pickup operation inputs return a CLI refusal without reading the issue", async () => {
  const w = await localQueue()
  const valid = { action: "bind", pickupId: `pickup-${"a".repeat(64)}`, worker: oldWorker }
  const posting = { ...valid, action: "posting-refused", refusedAt: Date.parse(at(0)) }
  const config = ["--config", w.paths.config]
  const state = ["--state", w.paths.state]
  const inputs = [
    [...pickupCheck, ...config, ...state, "--pickup-operation", "{"],
    [...operationFlags({ ...valid, action: "unknown" }), ...config, ...state],
    [...operationFlags({ ...valid, worker: "" }), ...config, ...state],
    [...operationFlags({ ...valid, pickupId: "other" }), ...config, ...state],
    [...operationFlags({ ...posting, refusedAt: 0 }), ...config, ...state],
    [...operationFlags({ ...posting, retryAt: posting.refusedAt }), ...config, ...state],
    [...operationFlags({ ...posting, retryAt: "later" }), ...config, ...state],
    [...operationFlags({ ...posting, reason: "untrusted" }), ...config, ...state],
    [...operationFlags({ ...valid, extra: true }), ...config, ...state],
    [...operationFlags({ ...valid, action: "successor", outcome: "ended-after-delivery", extra: true }), ...config, ...state],
    [...operationFlags(valid).filter(arg => arg !== "--pickup-receipts"), ...config, ...state],
    [...operationFlags(valid).filter(arg => arg !== "--resume" && arg !== `${repo}#7`), ...config, ...state],
    [...operationFlags(valid), ...config],
    [...operationFlags(valid), ...state],
  ]
  for (const argv of inputs) {
    let error = ""
    const code = await runDrainsCli({ argv, script, connect: assert.fail,
      env: { ...process.env, XDG_STATE_HOME: path.dirname(w.paths.state) },
      io: { stdout: { write: assert.fail }, stderr: { write: text => { error += text } } } })
    assert.equal(code, 2)
    assert.match(error, /No pickup operation was run/u)
  }
})

test("the successor operation settles a marked answer or waits for a verified issue change", async () => {
  const { w, offer } = await pendingPickup()
  const exact = { pickupId: offer.pickupId, worker: oldWorker }
  const bind = { action: "bind", ...exact }
  const request = { action: "successor", ...exact, outcome: "closed-before-delivery" }
  const op = (minute, operation) => w.poll(minute, { ...check, pickupOperation: operation })
  assert.equal((await op(1, bind)).errors[0]?.code, "drains_pickup_wrong_worker")
  assert.deepEqual(await w.ack(offer.pickupId), saved)
  assert.equal((await op(1, { ...bind, pickupId: `pickup-${"a".repeat(64)}` })).errors[0]?.code, "drains_pickup_wrong_worker")
  assert.equal((await op(1, bind)).pickupOperation?.status, "worker-bound")
  assert.equal((await op(1, bind)).pickupOperation?.status, "worker-bound")
  assert.equal((await op(1, { action: "posting-refused", ...exact, refusedAt: Date.parse(at(2)) })).errors[0]?.code, "drains_pickup_wrong_worker")
  w.set(2)
  w.comments = [{ id: 950, user: { login: "reader" }, updated_at: at(2), body: "The issue has changed." }]
  assert.equal((await op(2, request)).errors[0]?.code, "drains_pickup_unverified")
  w.set(3)
  w.comments.push({ id: 951, user: { login: "maintainer" }, updated_at: at(3), body: `Resolved.\n${offer.answerMarker}` })
  const result = await op(3, request)
  assert.deepEqual(result.pickupOperation, { status: "answered", commentId: 951 })
  assert.equal(result.pickupDispatch, undefined)
  assert.equal((await op(3, request)).errors[0]?.code, "drains_pickup_wrong_worker")
})

test("a successor's final dispatch retries when another observer wins the journal write", async () => {
  const { w, offer } = await pendingPickup()
  await w.ack(offer.pickupId)
  const exact = { pickupId: offer.pickupId, worker: oldWorker }
  const op = (minute, operation) => w.poll(minute, { ...check, pickupOperation: operation })
  assert.equal((await op(1, { action: "bind", ...exact })).pickupOperation?.status, "worker-bound")
  const { pickupOperation } = await op(2, { action: "successor", ...exact, outcome: "ended-after-delivery" })
  const next = pickupOperation.offer
  await w.ack(next.pickupId)
  const bind = { action: "bind", pickupId: next.pickupId, worker: "fixture-host:session-2" }
  assert.equal((await op(2, bind)).pickupOperation?.status, "worker-bound")
  w.issues[0].updated_at = at(3)
  w.comments = [{ id: 956, user: { login: "reader" }, updated_at: at(3), body: "Please verify the latch, too." }]
  assert.deepEqual((await w.poll(3, { ...receipts, peer: true })).pickups, [])
  const open = async () => {
    const opened = await w.openPickup()
    opened.journal.swap = async () => false
    return opened
  }
  const lost = await w.poll(3, { ...check, open })
  assert.equal(lost.errors[0]?.code, "drains_pickup_moved")
  assert.equal(lost.pickupDispatch, undefined)
  assert.deepEqual((await w.poll(3, check)).pickupDispatch?.offer, next)
})

test("successor admission must still use the original journal configuration after issue verification", async () => {
  const { w, offer } = await pendingPickup()
  await w.ack(offer.pickupId)
  const exact = { pickupId: offer.pickupId, worker: oldWorker }
  const op = (minute, operation) => w.poll(minute, { ...check, pickupOperation: operation })
  const bind = { action: "bind", ...exact }
  const request = { action: "successor", ...exact, outcome: "ended-after-delivery" }
  assert.equal((await op(1, {})).errors[0]?.code, "drains_pickup_unverified")
  w.configure("example/other")
  assert.equal((await op(1, bind)).errors[0]?.code, "drains_pickup_changed")
  w.configure()
  assert.equal((await op(1, bind)).pickupOperation?.status, "worker-bound")
  const changedRead = async () => {
    const opened = await w.openPickup()
    opened.journal.read = async () => ({ ...w.current, postingRetryAt: Date.parse(at(4)) })
    return opened
  }
  assert.equal((await w.poll(1, { ...check, pickupOperation: bind, open: changedRead })).errors[0]?.code, "drains_pickup_moved")
  const original = w.current
  const changedBinding = { ...w.binding, origin: "https://github.com/example/other.git" }
  w.configure(repo, changedBinding)
  assert.equal((await op(2, request)).errors[0]?.code, "drains_pickup_changed")
  w.configure()
  const get = w.api.get
  w.api.get = async (...args) => {
    const observed = await get(...args)
    w.configure(repo, changedBinding)
    return observed
  }
  assert.equal((await op(2, request)).errors[0]?.code, "drains_pickup_changed")
  assert.deepEqual(w.current, original)
  w.api.get = get
  w.configure()
  assert.equal((await op(2, bind)).pickupOperation?.status, "worker-bound")
  w.issues[0].updated_at = at(2)
  w.comments = [{ id: 958, user: { login: "reader" }, updated_at: at(2), body: "New work while the worker is bound." }]
  assert.deepEqual((await w.poll(2, receipts)).pickups, [])
  const queued = w.current.seen[7].pickupNews
  assert.equal(queued?.why, "comment 958")
  w.issues = []
  assert.deepEqual((await w.poll(3, { ...receipts, peer: true })).pickups, [])
  assert.equal((await op(3, request)).errors[0]?.code, "drains_pickup_obsolete")
  assert.deepEqual(w.current.seen[7].pickupNews, queued)
})

test("a successor retry keeps its prepared token if the first journal write loses", async () => {
  const { w, offer } = await pendingPickup()
  delete w.current.issues[7].news
  await w.ack(offer.pickupId)
  const exact = { pickupId: offer.pickupId, worker: oldWorker }
  const op = (minute, operation, open) => w.poll(minute, { ...check, pickupOperation: operation, open })
  assert.equal((await op(1, { action: "bind", ...exact })).pickupOperation?.status, "worker-bound")
  w.issues.push({ number: 8, title: "Verify another issue", created_at: at(2), updated_at: at(2) })
  const [unrelated] = (await w.poll(2, receipts)).pickups
  assert.equal(unrelated?.number, 8)
  const request = { action: "successor", ...exact, outcome: "ended-after-delivery" }
  const open = async () => {
    const opened = await w.openPickup()
    opened.journal.swap = async () => false
    return opened
  }
  const lost = await op(2, request, open)
  assert.equal(lost.errors[0]?.code, "drains_pickup_moved")
  const prepared = JSON.parse(readFileSync(w.paths.state, "utf8"))[repo].pickupAttempts[7].replacement
  let recoverState
  w.beforePush = () => {
    delete w.beforePush
    recoverState = readFileSync(w.paths.state, "utf8")
    writeFileSync(w.paths.state, "{}")
  }
  assert.equal((await op(2, request)).errors[0]?.code, "drains_pickup_moved")
  assert.deepEqual(JSON.parse(readFileSync(w.paths.state, "utf8")), {})
  writeFileSync(w.paths.state, recoverState)
  const changedRead = async () => {
    const opened = await w.openPickup()
    opened.journal.read = async () => ({ ...w.current, postingRetryAt: Date.parse(at(4)) })
    return opened
  }
  assert.equal((await op(2, request, changedRead)).errors[0]?.code, "drains_pickup_moved")
  const result = await op(2, request)
  assert.match(result.pickupOperation?.offer.claimMarker, new RegExp(prepared.token, "u"))
  assert.equal(result.pickupOperation.offer.why, "issue changed")
  assert.deepEqual((await w.poll(2, receipts)).pickups, [unrelated])
})

test("posting refusals cannot publish over invalid fenced records", async () => {
  const { w, offer } = await pendingPickup()
  await w.ack(offer.pickupId)
  const exact = { pickupId: offer.pickupId, worker: oldWorker }
  const op = (minute, operation) => w.poll(minute, { ...check, pickupOperation: operation })
  assert.equal((await op(1, { action: "bind", ...exact })).pickupOperation?.status, "worker-bound")
  const valid = w.current
  for (const corrupt of [
    next => { next.seen[7].pickupWorkers.push("not-a-worker-digest") },
    next => { next.seen[7].pickupNews = { change: "not-an-event-digest", why: "issue changed" } },
    next => { next.seen[7].pickupNews = { change: next.seen[7].change, why: "private details" } },
    next => { next.issues[7].worker = "not-a-worker-digest" },
    next => { next.issues[7].dispatchChange = "not-an-event-digest" },
    next => { next.issues[7].dispatchReviews = ["not-a-review"] },
    next => { next.issues[7].ancestorReceipt = true },
    next => { next.issues[7].previousOwners = [{ owner: next.issues[7].owner, offeredAt: "not-a-time" }] },
  ]) {
    const invalid = structuredClone(valid)
    corrupt(invalid)
    w.current = invalid
    const result = await op(2, { action: "posting-refused", ...exact, refusedAt: Date.parse(at(2)) })
    assert.equal(result.errors[0]?.code, "drains_pickup_journal_invalid")
    assert.equal(result.pickupOperation, undefined)
    assert.equal(w.current, invalid)
  }
})

for (const stage of ["before authorization", "after authorization"]) test(`withdrawing the only review ${stage} cannot start a successor`, async () => {
  const w = await localQueue()
  w.set(0)
  const status = { id: 952, user: { login: "maintainer" }, updated_at: at(0),
    body: "Look again by: 2026-12-01T01:01Z\n<!-- ouro-drain-status -->" }
  w.comments = [status]
  await w.poll(0, receipts)
  const [offer] = (await w.poll(1, receipts)).pickups
  assert.deepEqual(offer?.lookAgain, ["2026-12-01T01:01Z"])
  delete w.current.issues[7].news
  assert.deepEqual(await w.ack(offer.pickupId), saved)
  const exact = { pickupId: offer.pickupId, worker: oldWorker }
  const op = (minute, operation) => w.poll(minute, { ...check, pickupOperation: operation })
  assert.equal((await op(1, { action: "bind", ...exact })).pickupOperation?.status, "worker-bound")
  const request = { action: "successor", ...exact, outcome: "ended-after-delivery" }
  const successor = stage === "after authorization" ? (await op(2, request)).pickupOperation?.offer : null
  if (stage === "after authorization") assert.deepEqual(await w.ack(successor.pickupId), saved)
  w.set(3)
  w.comments = [{ ...status, updated_at: at(3), body: "<!-- ouro-drain-status -->" }]
  assert.deepEqual((await w.poll(3, { ...receipts, peer: true })).pickups, [])
  if (successor) {
    assert.equal((await w.poll(3, check)).errors[0]?.code, "drains_pickup_obsolete")
    assert.equal((await op(3, { action: "bind", pickupId: successor.pickupId, worker: "fixture-host:session-2" })).errors[0]?.code, "drains_pickup_obsolete")
  } else {
    assert.deepEqual((await op(3, request)).pickupOperation, { status: "no-work-remains" })
    assert.deepEqual((await w.poll(3, receipts)).pickups, [])
    w.issues[0].updated_at = at(4)
    w.comments.push({ id: 957, user: { login: "reader" }, updated_at: at(4), body: "A new repair is needed." })
    const laterPoll = await w.poll(4, receipts)
    assert.deepEqual(laterPoll.errors, [])
    const [later] = laterPoll.pickups
    assert.match(later?.why, /^comment 957\b/u)
    assert.notEqual(later.pickupId, offer.pickupId)
  }
})

for (const withdrawn of [false, true]) test(`a successor's marked answer does not replay a newly due review${withdrawn ? " withdrawn before settlement" : ""}`, async () => {
  const { w, offer } = await pendingPickup()
  assert.deepEqual(await w.ack(offer.pickupId), saved)
  const exact = { pickupId: offer.pickupId, worker: oldWorker }
  const op = (minute, operation) => w.poll(minute, { ...check, pickupOperation: operation })
  assert.equal((await op(1, { action: "bind", ...exact })).pickupOperation?.status, "worker-bound")
  const { pickupOperation } = await op(2, { action: "successor", ...exact, outcome: "closed-before-delivery" })
  const next = pickupOperation.offer
  assert.deepEqual(await w.ack(next.pickupId), saved)
  assert.equal((await op(2, { action: "bind", pickupId: next.pickupId, worker: "fixture-host:session-2" })).pickupOperation?.status, "worker-bound")
  w.issues[0].updated_at = at(3)
  w.comments = [{ id: 954, user: { login: "maintainer" }, updated_at: at(3),
    body: "Look again by: 2026-12-01T01:03Z\n<!-- ouro-drain-status -->" }]
  assert.deepEqual((await w.poll(3, { ...receipts, peer: true })).pickups, [])
  assert.deepEqual((await w.poll(3, check)).pickupDispatch?.lookAgain, ["2026-12-01T01:03Z"])
  w.issues[0].updated_at = at(4)
  if (withdrawn) w.comments[0] = { ...w.comments[0], updated_at: at(4), body: "<!-- ouro-drain-status -->" }
  w.comments.push({ id: 955, user: { login: "maintainer" }, updated_at: at(4), body: `Checked the hinge.\n${next.answerMarker}` })
  const settled = await w.poll(4, receipts)
  assert.equal(settled.pickupState[repo][0].commentId, 955)
  assert.deepEqual(settled.pickups, [])
  assert.equal(w.current.reviewed?.[7]?.includes("2026-12-01T01:03Z") === true, !withdrawn)
  assert.deepEqual((await w.poll(5, { ...receipts, peer: true })).pickups, [])
})

test("retiring a dead review worker preserves the prior claimant", async () => {
  const { w, offer } = await pendingPickup()
  w.issues[0].updated_at = at(2)
  w.comments = [
    { id: 959, user: { login: "maintainer" }, updated_at: at(2), body: `Working.\n${offer.claimMarker}` },
    { id: 960, user: { login: "maintainer" }, updated_at: at(2),
      body: "Look again by: 2026-12-01T01:03Z\n<!-- ouro-drain-status -->" },
  ]
  assert.equal((await w.poll(2, receipts)).pickupState[repo][0].commentId, 959)
  const [review] = (await w.poll(3, receipts)).pickups
  assert.equal(review?.priorClaim, 959)
  assert.deepEqual(await w.ack(review.pickupId), saved)
  const exact = { pickupId: review.pickupId, worker: oldWorker }
  const op = (minute, operation) => w.poll(minute, { ...check, pickupOperation: operation })
  assert.equal((await op(3, { action: "bind", ...exact })).pickupOperation?.status, "worker-bound")
  w.comments.pop()
  w.issues[0].updated_at = at(4)
  assert.deepEqual((await w.poll(4, { ...receipts, peer: true })).pickups, [])
  assert.deepEqual((await op(4, { action: "successor", ...exact, outcome: "ended-after-delivery" })).pickupOperation, { status: "no-work-remains" })
  w.issues[0].updated_at = at(5)
  w.comments.push({ id: 961, user: { login: "reader" }, updated_at: at(5), body: "The latch is broken too." })
  const [later] = (await w.poll(5, receipts)).pickups
  assert.equal(later?.priorClaim, 959)
  assert.match(later.message, /issuecomment-959.*Do not start another writer/u)
})

test("a shared pickup tells the worker to claim and start free work, not send a receipt", async () => {
  const { offer } = await pendingPickup()
  assert.match(offer.message, /Before drafting a comment.*finished stdin text.*fresh private folder.*If preparation fails, don't post.*Compare the full saved comment.*answerMarker without claiming/u)
  assert.match(offer.message, /free and you can start it now.*post a claim.*claimMarker.*Read back the marked claim and new replies.*still needed, authorized and not held, start it.*not just acknowledge/u)
  assert.match(offer.message, /configured account.*matching marker on its own line at the end/u)
  assert.match(offer.message, /only needs a substantive answer.*answerMarker without claiming.*Read it back with any new replies.*still answers the question/u)
  assert.match(offer.message, /cannot take the work or the claim is refused.*write outcome is unclear, check the issue.*cannot verify ownership, report it as unknown.*Do not start work without a verified claim, or mark a refusal or receipt as an answer.*verified claim but cannot continue.*handoff rules/u)
})

const bodyEdit = (id, minute, bot = false) => ({ id, editedAt: at(minute), deletedAt: null,
  editor: bot ? { type: "Bot", login: "updates[bot]" } : { type: "User", login: "reader" } })

function meterWindow(w, limit, reset, unchanged = false) {
  const api = snapshotApi(w)
  if (unchanged) api.changedIssues = async () => ({ notModified: true })
  let calls = 0
  const checked = new Set()
  for (const [name, read] of Object.entries(api)) {
    if (typeof read !== "function") continue
    w.api[name] = async (...args) => {
      calls++
      if (name === "editPage") checked.add(args[1])
      return read(...args)
    }
  }
  w.api.quota = () => ({ limit, remaining: limit - calls, reset: Date.parse(at(reset)) / 1000, at: at(reset - 60) })
  w.api.calls = () => ({ total: calls, notModified: unchanged ? 1 : 0 })
  return checked
}

const linkedIssue = (number, minute, body = "") => ({
  id: 100 + number, event: "cross-referenced", created_at: at(minute), source: { issue: { id: 200 + number, number, body } },
})

test("an unread changed body cannot be dismissed as bot-only behind a full window with no original edit", async () => {
  const w = await localQueue()
  w.issues = [1, 2].map(number => ({ number, title: "Original", updated_at: at(0) }))
  meterWindow(w, 37, 60)
  await w.poll(0)
  w.issues[1].body = "Automated refresh"
  w.issues[1].updated_at = at(3)
  w.editsByIssue = { 2: Array.from({ length: 100 }, (_, i) => bodyEdit(`B${i}`, 3, true)) }
  meterWindow(w, 5000, 121)
  const result = await w.poll(61)
  assert.equal(result.errors[0]?.code, "drains_seed_history_unknown")
  assert.equal(w.current.seeded, false)
  assert.deepEqual(result.pickups, [])
})

test("an unread reply with missing creation time cannot displace an original comment", async () => {
  const w = await localQueue()
  w.issues = [1, 2].map(number => ({ number, title: "Original", updated_at: at(0) }))
  w.commentsByIssue = { 2: [{ id: 20, user: { login: "reader" }, body: "Existing", updated_at: at(0) }] }
  meterWindow(w, 37, 60)
  await w.poll(0)
  w.issues[1].updated_at = at(1)
  w.commentsByIssue[2].push({ id: 21, user: { login: "reader" }, body: "New", created_at: null, updated_at: at(1) })
  meterWindow(w, 5000, 121)
  assert.equal((await w.poll(61)).errors[0]?.code, "drains_seed_history_unknown")
  w.commentsByIssue[2][1].created_at = at(2)
  const inconsistent = await w.poll(61, { peer: true })
  assert.deepEqual(inconsistent.pickups, [])
  assert.equal(inconsistent.errors[0]?.code, "drains_seed_history_unknown")
  assert.equal(w.current.seedRemaining[2].held, undefined)
  w.commentsByIssue[2][1].created_at = at(1)
  assert.equal((await w.poll(62)).pickups[0]?.why, "comment 21 by reader")
})

for (const stage of ["first listing", "complete inventory"]) test(`a poll that loses the ${stage} write to a partial checkpoint cannot report success`, async () => {
  const w = await localQueue()
  w.issues = [1, 2].map(number => ({ number, title: "Existing", updated_at: at(0) }))
  let peer
  w.beforePush = async next => {
    if (stage === "complete inventory" && !next.seeded) return
    delete w.beforePush
    meterWindow(w, 37, 60)
    peer = await w.poll(0, { peer: true })
  }
  const lost = await w.poll(0)
  const saved = JSON.parse(readFileSync(w.paths.state))[repo]
  assert.equal(peer.errors[0]?.code, "drains_rate_limited")
  assert.deepEqual(Object.keys(w.current.seedRemaining), ["2"])
  assert.equal(lost.errors[0]?.code, "drains_issues_deferred")
  assert.deepEqual(lost.pickups, [])
  assert.equal(saved.seeded, false)
  assert.equal(saved.lastOkAt, undefined)
  assert.equal(saved.syncedAt, undefined)
  if (stage === "complete inventory") {
    assert.deepEqual(saved.seen, w.current.seen)
    assert.deepEqual(saved.seedRemaining, w.current.seedRemaining)
  }
  meterWindow(w, 5000, 121)
  assert.deepEqual((await w.poll(61)).pickups, [])
  assert.equal(w.current.seeded, true)
})

test("a cold observer resumes only the original seed members and refuses a changed issue ID", async () => {
  const w = await observers()
  const [a, b] = w.hosts
  w.issues = [1, 2].map(number => ({ number, title: "Existing", updated_at: at(0) }))
  meterWindow(w, 37, 60)
  const partial = await a.poll(0)
  assert.equal(partial.errors[0].code, "drains_rate_limited")
  assert.equal((await w.journal.read()).seeded, false)
  w.issues[1].id = 999
  w.issues.push({ number: 3, title: "New arrival", created_at: at(2), updated_at: at(2) })
  meterWindow(w, 5000, 121)
  const changed = await b.poll(61)
  assert.equal(changed.errors[0].code, "drains_pickup_stale")
  assert.deepEqual(changed.pickups, [])
  assert.equal((await w.journal.read()).seeded, false)
  delete w.issues[1].id
  const completed = await b.poll(62)
  assert.deepEqual(completed.errors, [])
  assert.deepEqual(completed.pickups.map(event => event.number), [3])
  assert.equal((await w.journal.read()).seeded, true)
})

test("a malformed partial journal cannot mark an unverified issue as eligible", async () => {
  const w = await observers()
  w.issues = [1, 2].map(number => ({ number, title: "Existing", updated_at: at(0) }))
  meterWindow(w, 37, 60)
  await w.hosts[0].poll(0)
  const checkpoint = await w.journal.read()
  for (const mismatch of [
    { seedRemaining: { 1: checkpoint.seedRemaining[2] } }, // verified member also listed as unread
    { seedRemaining: { 2: 702 } }, // old ID-only checkpoint lacks the original revision
    { seedRemaining: { 2: { ...checkpoint.seedRemaining[2], held: checkpoint.seen[1] } } },
    { seedWindow: { from: at(2), through: at(1) } },
    { card: "issue-pickup:github.com/example/another" },
    { policy: "different observer policy" },
    { seeded: true }, // a completed inventory cannot still have unread members
  ]) {
    assert.equal(await w.journal.swap(await w.journal.read(), { ...checkpoint, ...mismatch }), true)
    const refused = await w.hosts[1].poll(61)
    assert.equal(refused.errors[0].code, "drains_pickup_journal_invalid")
    assert.deepEqual(refused.pickups, [])
  }
})

test("shared pickup compares adjacent bot reports by meaning but preserves human edits", async () => {
  const w = await localQueue()
  w.set(0)
  const report = (id, minute, text, login = "updates[bot]") => ({
    id, user: { login }, body: text, created_at: at(id - 1), updated_at: at(minute),
  })
  w.comments = [report(1, 0, "Passed run #123, took 2s")]
  await w.poll(0)
  w.set(1)
  w.comments[0] = report(1, 1, "Passed run #124, took 3s")
  const refresh = await w.poll(1, { peer: true })
  assert.equal(refresh.pickups.length, 0, "editing the same bot report is quiet")
  assert.deepEqual(refresh.errors, [])
  w.set(2)
  w.comments.push(report(2, 2, "Passed run #125, took 7s"))
  assert.deepEqual((await w.poll(2)).pickups, [], "a separate repeat stays quiet")
  w.set(3)
  w.comments[1] = report(2, 3, "Failed run #126, took 3s")
  assert.equal((await w.poll(3)).pickups[0]?.why, "comment 2 by updates[bot]")
  w.set(4)
  w.comments[1] = report(2, 4, "Passed run #127, took 1s")
  assert.equal((await w.poll(4)).pickups[0]?.why, "comment 2 by updates[bot]", "recovery is news even when a different older report said passed")
  w.set(5)
  w.comments.push(report(3, 5, "Passed run #128, took 2s", "reader"))
  assert.equal((await w.poll(5)).pickups.length, 1)
  w.set(6)
  w.comments[2] = report(3, 6, "Passed run #129, took 3s", "reader")
  assert.equal((await w.poll(6)).pickups[0]?.why, "comment 3 by reader")
})

test("a shared snapshot rejects a bot listing paired with a different human body in the same second", async () => {
  const w = await localQueue()
  w.set(0)
  await w.poll(0)
  w.set(1)
  w.issues[0].body = "Bot refresh"
  w.actual = { ...w.issues[0], body: "A correction" }
  w.edits = [bodyEdit("B1", 1, true), bodyEdit("H1", 1)]
  const skew = await w.poll(1)
  w.issues = [w.actual]
  const next = await w.poll(2, { peer: true })
  assert.deepEqual([skew.pickups.length, next.pickups.length], [0, 1])
  assert.equal(skew.errors.length, 1)
  assert.doesNotMatch(JSON.stringify(w.current), /A correction|Repair|Bot refresh/u)
})

test("a shared snapshot seeds the initial human edit before a bot-only refresh", async () => {
  const w = await localQueue()
  w.set(0)
  w.edits = [bodyEdit("H0", 0)]
  await w.poll(0)
  w.set(1)
  w.issues[0].body = "Automated table"
  w.edits.push(bodyEdit("B1", 1, true))
  const result = await w.poll(1, { peer: true })
  assert.deepEqual(result.pickups, [])
  assert.deepEqual(result.errors, [])
  w.issues[0].body = "Correction"
  w.edits.push(bodyEdit("H1", 1))
  assert.equal((await w.poll(2)).pickups.length, 1)
})

test("a shared snapshot counts distinct reopen IDs from one actor within one second across a close", async () => {
  const w = await localQueue()
  w.set(0)
  await w.poll(0)
  const event = (id, event) => ({ id, event, actor: { login: "maintainer" }, created_at: at(1) })
  w.set(1)
  w.events.push(event(10, "reopened"))
  const first = await w.poll(1)
  w.issues = []
  w.events.push(event(11, "closed"))
  const close = await w.poll(2)
  w.set(1)
  w.events.push(event(12, "reopened"))
  const second = await w.poll(3, { peer: true })
  assert.deepEqual([first.pickups.length, close.pickups.length, second.pickups.length], [1, 0, 1])
  assert.notEqual(first.pickups[0].claimMarker, second.pickups[0].claimMarker)
  assert.deepEqual((await w.poll(4)).pickups, [])
})

test("a shared snapshot compares adjacent versions of one comment, including A to B to A in one second", async () => {
  const w = await localQueue()
  w.set(0)
  await w.poll(0)
  w.set(1)
  const offers = []
  for (const [index, body] of ["A", "B", "A"].entries()) {
    w.comments = [{ id: 41, user: { login: "reader" }, body, updated_at: at(1) }]
    offers.push(...(await w.poll(index + 1, { peer: index === 1 })).pickups)
  }
  assert.equal(offers.length, 3)
  assert.equal(new Set(offers.map(offer => offer.claimMarker)).size, 3)
  assert.deepEqual((await w.poll(4)).pickups, [])
})

test("a shared snapshot holds a winner through truncated history and a disappearing claim", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const [first] = (await w.poll(1)).pickups
  const resume = { resume: `${repo}#7` }
  w.page = { total: 101, hasMore: true }
  const truncated = await w.poll(2, resume)
  assert.equal(truncated.resumed, undefined)
  assert.equal(truncated.errors.length, 1)
  delete w.page
  w.set(3)
  w.comments = [{ id: 41, user: { login: "maintainer" }, body: `Taking this.\n${first.claimMarker}`, updated_at: at(3) }]
  const read = w.api.comments
  let calls = 0
  w.api.comments = async (...args) => ++calls === 1 ? read(...args) : []
  const torn = await w.poll(3, resume)
  assert.equal(torn.pickupState[repo][0].status, "unconfirmed")
  assert.equal(torn.resumed, undefined)
  assert.equal(torn.errors.length, 1)
  w.api.comments = read
  w.comments = []
  assert.equal((await w.poll(4, resume)).resumed.claimMarker, first.claimMarker)
})

test("interrupted verification and incomplete comment metadata leave the original winner recoverable", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const [offer] = (await w.poll(1)).pickups
  w.set(2)
  const current = structuredClone(w.current)
  const resume = { resume: `${repo}#7` }
  const get = w.api.get
  let reads = 0
  w.api.get = async route => {
    if (++reads === 2) throw new Error("Interrupted after the first read")
    return get(route)
  }
  const interrupted = await w.poll(2, resume)
  assert.equal(interrupted.errors.length, 1)
  assert.equal(interrupted.resumed, undefined)
  assert.deepEqual(w.current, current)
  w.api.get = get
  const claim = { id: 43, user: { login: "maintainer" }, body: `Taking it.\n${offer.claimMarker}`, updated_at: at(2) }
  for (const partial of [{ user: null }, { updated_at: "invalid" }, { id: null }, { body: null }]) {
    w.comments = [{ ...claim, ...partial }]
    const held = await w.poll(3, resume)
    assert.equal(held.errors[0]?.code, "drains_pickup_snapshot_incomplete")
    assert.equal(held.resumed, undefined)
    assert.deepEqual(w.current, current)
  }
  w.comments = [{ ...claim, body: `<!-- internal -->\n${offer.claimMarker}` }]
  const retry = await w.poll(4, resume)
  assert.equal(retry.pickupState[repo][0].status, "unconfirmed")
  assert.equal(retry.resumed.claimMarker, offer.claimMarker)
})

test("a newer observer winning during confirmation fences the stale local pickup and resume", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  let peer
  w.afterPush = async () => {
    delete w.afterPush
    w.set(2)
    w.issues[0].title = "Revised by a reader"
    peer = await w.poll(2, { peer: true })
  }
  const stale = await w.poll(1)
  assert.deepEqual(stale.pickups, [])
  assert.equal(stale.errors[0]?.code, "drains_pickup_journal_invalid")
  assert.equal(peer.pickups.length, 1)
  const resume = `${repo}#7`
  assert.equal((await w.poll(3, { resume })).resumed, undefined)
  assert.deepEqual((await w.poll(4, { resume, peer: true })).resumed, peer.pickups[0])
})

test("another local poll finishing during the issue read wins once and keeps its recovery marker", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const get = w.api.get
  let winner
  w.api.get = async route => {
    w.api.get = get
    winner = await w.poll(2)
    return get(route)
  }
  const late = await w.poll(1)
  assert.deepEqual(late.pickups, [])
  assert.equal(winner.pickups.length, 1)
  const retry = await w.poll(3, { resume: `${repo}#7` })
  assert.deepEqual(retry.resumed, winner.pickups[0])
  assert.deepEqual(retry.pickups, [])
})

test("a cold observer losing to its own prepared admission has no call receipt and cannot release a second offer", async () => {
  const w = await localQueue()
  await w.poll(0, { peer: true })
  w.set(1)
  const prepared = Promise.withResolvers()
  const release = Promise.withResolvers()
  w.beforePush = () => { prepared.resolve(); return release.promise }
  const get = w.api.get
  let winner
  w.api.get = async route => {
    w.api.get = get
    winner = w.poll(2)
    await prepared.promise
    return get(route)
  }
  const late = await w.poll(1).finally(release.resolve)
  assert.equal(late.calls, 0)
  assert.deepEqual(late.pickups, [])
  const offered = await winner
  assert.equal(offered.pickups.length, 1)
  assert.deepEqual((await w.poll(3, { resume: `${repo}#7` })).resumed, offered.pickups[0])
})

test("a closed, unconfirmed admission outlives ordinary retention without granting recovery", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.issues = [7, 8].map(number => ({ number, title: "Repair", updated_at: at(1) }))
  const [answered] = (await w.poll(1)).pickups
  w.comments = [{ id: 72, user: { login: "maintainer" }, body: `Fixed.\n${answered.answerMarker}`, updated_at: at(2) }]
  w.issues = []
  const closed = await w.poll(2)
  assert.deepEqual(closed.pickupState[repo].map(item => item.status), ["answered", "unconfirmed"])
  const later = await w.poll(31 * 24 * 60, { resume: `${repo}#8` })
  assert.equal(later.resumed, undefined)
  assert.deepEqual(later.pickups, [])
  assert.deepEqual(later.pickupState[repo].map(item => item.number), [8])
})

test("switching a named drain in place or rebinding an existing pickup cannot start work", async () => {
  const named = await localQueue()
  writeFileSync(named.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", session: "original" }] }))
  await named.poll(0)
  named.configure()
  named.set(1)
  const shared = await localQueue()
  await shared.poll(0)
  shared.set(1)
  shared.configure(repo, { ...shared.binding, origin: "https://github.com/example/another.git" })
  for (const w of [named, shared]) {
    const refused = await w.poll(1)
    assert.equal(refused.errors[0]?.code, "drains_pickup_journal_invalid")
    assert.deepEqual(refused.pickups, [])
  }
  writeFileSync(shared.paths.config, JSON.stringify({ drains: [{ repo: "Example/Widgets", session: "replacement" }] }))
  await assert.rejects(shared.poll(2), /restore pickupJournal/u)
  shared.configure()
  assert.equal((await shared.poll(3)).pickups.length, 1)
})

test("a cross-reference retains its identity and a truncated timeline cannot erase it", async () => {
  const w = await localQueue()
  w.set(0)
  await w.poll(0)
  w.set(1)
  const reference = { event: "cross-referenced", created_at: at(1), node_id: "R1", source: { issue: { id: 109, number: 9 } } }
  w.api.timeline = async () => [reference]
  assert.equal((await w.poll(1)).pickups[0]?.why, "cross-reference from example/widgets#9")
  assert.deepEqual((await w.poll(2)).pickups, [])
  const observed = structuredClone(w.current)
  for (const timeline of [
    [], [reference, reference],
    [reference, { ...linkedIssue(10, 2), source: {} }],
    [reference, { ...linkedIssue(10, 2), created_at: "invalid" }],
  ]) {
    w.api.timeline = async () => timeline
    const refused = await w.poll(3)
    assert.equal(refused.errors[0]?.code, "drains_pickup_snapshot_incomplete")
    assert.deepEqual(w.current, observed)
  }
})

test("a shared snapshot uses one conditional listing and no issue reads on an idle 304", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  await w.poll(1)
  const calls = []
  w.api.changedIssues = async () => { calls.push("listing"); return { notModified: true } }
  for (const method of ["editPage", "comments", "issueEvents", "timeline", "get"]) {
    w.api[method] = async () => { calls.push(method); throw new Error("Unexpected read") }
  }
  const idle = await w.poll(2)
  assert.deepEqual(calls, ["listing"])
  assert.deepEqual(idle.errors, [])
  assert.deepEqual(idle.pickups, [])
})

test("a hold ending on a 304 admits one shared review and keeps the original receipt until saved", async () => {
  const w = await localQueue()
  w.set(0)
  w.issues[0].body = "Look again by: 2026-12-01T17:00Z\nHold: h7:build\nLook again by: 2026-12-01T18:00Z\nHold: h7:delete\nLook again by: 2026-12-01T19:00Z\nHold: https://private.invalid/note"
  w.api.changedIssues = async () => ({ notModified: true })
  const peer = { ...receipts, peer: true }
  await w.poll(0, receipts)
  await w.poll(0, peer)
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", pickupJournal: w.binding }], endedHolds: ["h7:build", "private:unrelated"] }))
  const [first] = (await w.poll(1, receipts)).pickups
  assert.deepEqual(first?.endedHolds, ["h7:build"])
  assert.match(first.message, /h7:build/u)
  assert.match(first.message, /Keep every other wait.*Do not claim or start held work.*post a claim/u)
  assert.doesNotMatch(first.message, /time passed|h7:delete/u)
  assert.deepEqual((await w.poll(2, peer)).pickups, [])
  assert.deepEqual((await w.poll(3, receipts)).pickups, [first])
  assert.deepEqual(await w.ack(first.pickupId, { now: Date.parse(at(4)) }), saved)
  assert.deepEqual((await w.poll(100, receipts)).pickups, [])
  assert.deepEqual((await w.poll(101, peer)).pickups, [])
  assert.doesNotMatch(JSON.stringify(w.current), /private:unrelated|private\.invalid/u)
})

test("a second hold ending and a later clock never repeat an admitted part under a new pickup token", async () => {
  const w = await localQueue()
  const end = (...endedHolds) => writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", pickupJournal: w.binding }], endedHolds }))
  const time = "2026-12-01T01:04Z"
  w.set(0)
  w.issues[0].body = `Look again by: ${time}\nHold: h7:build\nLook again by: 2026-12-01T18:00Z\nHold: h7:delete`
  w.api.changedIssues = async () => ({ notModified: true })
  await w.poll(0, receipts)
  end("h7:build")
  const [build] = (await w.poll(1, receipts)).pickups
  assert.deepEqual(build.endedHolds, ["h7:build"])
  assert.deepEqual(await w.ack(build.pickupId), saved)
  end("h7:build", "h7:delete")
  const [remove] = (await w.poll(2, receipts)).pickups
  assert.notEqual(remove.pickupId, build.pickupId)
  assert.deepEqual(remove.endedHolds, ["h7:delete"])
  assert.doesNotMatch(remove.message, /h7:build/u)
  assert.deepEqual(await w.ack(remove.pickupId), saved)
  const [clock] = (await w.poll(4, receipts)).pickups
  assert.deepEqual(clock.lookAgain, [time])
  assert.equal(clock.endedHolds, undefined)
  assert.doesNotMatch(clock.message, /h7:/u)
  assert.deepEqual((await w.poll(5, receipts)).pickups, [clock])
})

test("a hold pickup awaiting a runner save keeps its receipt while another review comes due", async () => {
  const w = await localQueue()
  w.set(0)
  const time = "2026-12-01T01:02Z"
  w.issues[0].body = `Look again by: ${time}\nHold: h7:build`
  await w.poll(0, receipts)
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", pickupJournal: w.binding }], endedHolds: ["h7:build"] }))
  const [first] = (await w.poll(1, receipts)).pickups
  assert.deepEqual((await w.poll(2, { ...receipts, peer: true })).pickups, [])
  assert.deepEqual((await w.poll(2, receipts)).pickups, [first])
  assert.deepEqual(await w.ack(first.pickupId), saved)
  const [clock] = (await w.poll(3, receipts)).pickups
  assert.deepEqual(clock.lookAgain, [time])
  assert.equal(clock.endedHolds, undefined)
})

for (const answered of [false, true]) test(`a peer ${answered ? "can follow a marked answer" : "defers to the winner"} without replaying a manually offered hold`, async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const time = "2026-12-01T01:01Z"
  w.issues[0].body = `Look again by: ${time}\nLook again by: 2026-12-01T18:00Z\nHold: h7:build`
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", pickupJournal: w.binding }], endedHolds: ["h7:build"] }))
  const [first] = (await w.poll(1)).pickups
  assert.deepEqual(first.endedHolds, ["h7:build"])
  assert.deepEqual(first.lookAgain, [time])
  w.issues[0].updated_at = at(2)
  if (answered) w.comments.push({ id: 1, user: { login: "maintainer" }, body: `Checked.\n${first.answerMarker}`, updated_at: at(2) })
  w.comments.push({ id: 2, user: { login: "reader" }, body: "New information", updated_at: at(2) })
  const other = await w.poll(2, { peer: true })
  if (!answered) {
    assert.deepEqual(other.pickups, [])
    assert.equal(other.errors[0]?.code, "drains_issues_deferred")
  }
  const [changed] = answered ? other.pickups : (await w.poll(3)).pickups
  assert.equal(changed.why, "comment 2 by reader")
  assert.deepEqual(changed.lookAgain, answered ? undefined : [time])
  assert.equal(changed.endedHolds, undefined)
  assert.doesNotMatch(changed.message, /h7:build/u)
})

for (const lostReply of [false, true]) for (const news of [false, true]) test(`${lostReply ? "an unprinted manual hold" : "an unsaved hold"} survives ${news ? "ordinary news" : "another part being withdrawn"} on the same issue`, async () => {
  const w = await localQueue()
  const mode = lostReply ? {} : receipts
  const peer = { ...mode, peer: true }
  const wait = key => `Look again by: 2026-12-01T17:00Z\nHold: h7:${key}`
  w.set(0)
  const note = { id: 1, user: { login: "maintainer" }, body: `${wait("build")}\n${wait("delete")}\n<!-- ouro-drain-status -->`, updated_at: at(0) }
  w.comments = [note]
  await w.poll(0, mode)
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", pickupJournal: w.binding }], endedHolds: ["h7:build", "h7:delete"] }))
  if (lostReply) w.afterPush = () => { throw new Error("Lost admission reply") }
  const admitted = await w.poll(1, mode)
  delete w.afterPush
  const [first] = admitted.pickups
  if (lostReply) {
    assert.deepEqual(admitted.pickups, [])
    assert.equal(admitted.errors.length, 1)
  } else assert.deepEqual(first.endedHolds, ["h7:build", "h7:delete"])
  const owner = w.current.issues[7].owner
  if (news) w.comments.push({ id: 2, user: { login: "reader" }, body: "New information", updated_at: at(2) })
  else Object.assign(note, { body: `${wait("delete")}\n<!-- ouro-drain-status -->`, updated_at: at(2) })
  w.set(2)
  w.issues.push({ number: 8, title: "Also due", updated_at: at(2), created_at: at(2) })
  const other = await w.poll(2, peer)
  assert.deepEqual(other.pickups.map(event => event.number), [8])
  assert.equal(w.current.issues[7]?.owner, owner)
  const [replacement] = (await w.poll(3, mode)).pickups
  assert.deepEqual(replacement?.endedHolds, news ? ["h7:build", "h7:delete"] : ["h7:delete"])
  assert.equal(replacement.why, news ? "comment 2 by reader" : "hold ended")
  if (!lostReply) {
    assert.deepEqual(await w.ack(first.pickupId), stale)
    assert.deepEqual((await w.poll(4, receipts)).pickups, [replacement])
    assert.deepEqual(await w.ack(replacement.pickupId), saved)
  }
  assert.deepEqual((await w.poll(5, mode)).pickups, [])
})

test("two journal observers racing on an untouched look-again time admit one review per time", async t => {
  const w = await observers()
  const [a, b] = w.hosts
  w.change(1, "Synthetic hold")
  w.issues[0].body = "Look again by: 2026-12-01T01:05Z\nLook again by: private-note"
  w.comments = [
    { id: 1, user: { login: "Maintainer" }, body: "Look again by: 2026-12-01T01:03Z", updated_at: at(1) },
    { id: 2, user: { login: "reader" }, body: "Look again by: 2026-12-01T01:02Z", updated_at: at(1) },
  ]
  assert.deepEqual((await a.poll(1)).pickups, [])
  assert.deepEqual((await b.poll(1)).pickups, [])
  const status = (await b.run(1, "status")).status.join(" ")
  assert.match(status, /#7: invalid look-again time/u)
  assert.doesNotMatch(status, /private-note/u)
  const calls = []
  w.api.changedIssues = async () => { calls.push("listing"); return { notModified: true } }
  for (const method of ["editPage", "comments", "issueEvents", "timeline", "get"]) {
    const read = w.api[method]
    w.api[method] = async (...args) => { calls.push(method); return read(...args) }
  }
  const race = async minute => {
    const results = await Promise.all([a.poll(minute), b.poll(minute)])
    assert.deepEqual(results.flatMap(result => result.errors), [])
    return results.flatMap(result => result.pickups)
  }
  assert.deepEqual(await race(2), [])
  assert.deepEqual(calls.splice(0), ["listing", "listing"])
  const first = await race(3)
  assert.deepEqual(first.map(pickup => [pickup.number, pickup.why, pickup.lookAgain]), [[7, "look-again time passed", ["2026-12-01T01:03Z"]]])
  assert.match(first[0].message, /A passed time is a reminder to check/u)
  assert.doesNotMatch(JSON.stringify(await w.journal.read()), /Synthetic hold|private-note|Look again by:|Maintainer/u)
  const dueCalls = calls.splice(0).length
  assert.deepEqual(await race(4), [])
  // A loser rechecks the inventory once before using conditional reads again.
  calls.length = 0
  assert.deepEqual(await race(4), [])
  assert.deepEqual(calls.splice(0), ["listing", "listing"])
  w.comments.push({ id: 3, user: { login: "maintainer" }, body: `Checked.\n${first[0].answerMarker}`, updated_at: at(4) })
  w.issues[0].updated_at = at(4)
  const second = await race(5)
  assert.deepEqual(second.map(pickup => pickup.lookAgain), [["2026-12-01T01:05Z"]])
  assert.notEqual(second[0].claimMarker, first[0].claimMarker)
  assert.deepEqual(await race(6), [])
  t.diagnostic(`Two observers: 1 request each on quiet 304s before and after; ${dueCalls} total on the first race including snapshot verification.`)
})

test("only the winner retries an unanswered look-again pickup after the runner saves, even across lost pushes", async () => {
  const w = await localQueue()
  const peer = { ...receipts, peer: true }
  w.set(0)
  w.issues[0].body = "Look again by: 2026-12-01T01:01Z"
  await w.poll(0, receipts)
  w.afterPush = () => { throw new Error("lost reply") }
  assert.deepEqual((await w.poll(1, receipts)).pickups, [])
  delete w.afterPush
  assert.deepEqual((await w.poll(95, peer)).pickups, [])
  const [first] = (await w.poll(95, receipts)).pickups
  assert.deepEqual((await w.poll(190, peer)).pickups, [])
  assert.deepEqual((await w.poll(190, receipts)).pickups, [first])
  assert.deepEqual(await w.ack(first.pickupId, { now: Date.parse(at(191)) }), saved)
  w.api.changedIssues = async () => ({ notModified: true })
  assert.deepEqual((await w.poll(280, receipts)).pickups, [])
  assert.deepEqual((await w.poll(281, peer)).pickups, [])
  const [again] = (await w.poll(281, receipts)).pickups
  assert.deepEqual(again?.lookAgain, ["2026-12-01T01:01Z"])
  assert.notEqual(again.pickupId, first.pickupId)
  assert.match(again.message, /link what shows it.*remove its line.*what you found.*new .*Look again by:/iu)
  assert.deepEqual(await w.ack(first.pickupId), stale)
  assert.deepEqual((await w.poll(282, receipts)).pickups, [again])
  assert.deepEqual((await w.poll(282, peer)).pickups, [])
  assert.deepEqual(await w.ack(again.pickupId, { now: Date.parse(at(380)) }), saved)
  w.issues[0].updated_at = at(381)
  w.comments.push({ id: 23, user: { login: "maintainer" }, updated_at: at(381), body: `Checking.\n${again.claimMarker}` })
  const claimed = await w.poll(381, peer)
  assert.deepEqual(claimed.pickups, [])
  assert.equal(claimed.pickupState[repo][0].status, "claimed")
  const [followUp] = (await w.poll(471, peer)).pickups
  assert.deepEqual(followUp.lookAgain, again.lookAgain)
  assert.match(followUp.message, /issuecomment-23/u)
})

test("a legacy look-again winner without local delivery times can renew only after a full turn from the journal offer", async () => {
  const w = await localQueue()
  w.set(0)
  w.issues[0].body = "Look again by: 2026-12-01T01:00Z"
  const [first] = (await w.poll(0, receipts)).pickups
  assert.deepEqual(await w.ack(first.pickupId, { now: Date.parse(at(0)) }), saved)
  const legacy = JSON.parse(readFileSync(w.paths.state))
  const winner = legacy[repo].pickupAttempts[7]
  delete winner.receipt.savedAt
  delete winner.releasedAt
  delete legacy[repo].reviewOffers
  delete w.current.reviewOffers
  writeFileSync(w.paths.state, JSON.stringify(legacy))
  assert.deepEqual((await w.poll(89, receipts)).pickups, [])
  assert.deepEqual((await w.poll(90, { ...receipts, peer: true })).pickups, [])
  const [renewed] = (await w.poll(90, receipts)).pickups
  assert.deepEqual(renewed.lookAgain, first.lookAgain)
  assert.notEqual(renewed.pickupId, first.pickupId)
})

test("a shared pickup marker confirms ownership but a live look-again time still needs an answer", async () => {
  const w = await localQueue()
  w.set(0)
  w.comments = [{ id: 1, user: { login: "maintainer" }, body: "Look again by: 2026-12-01T01:01Z", updated_at: at(0) }]
  await w.poll(0)
  const [first] = (await w.poll(1)).pickups
  w.set(2)
  w.comments.push({ id: 71, user: { login: "maintainer" }, updated_at: at(2), body: `Checking.\n${first.claimMarker}` })
  const confirmed = await w.poll(2, { peer: true })
  assert.equal(confirmed.pickupState[repo][0].status, "claimed")
  assert.equal(readPickupReceipt(w.current.issues[7], w.comments, w.api.login), undefined, "a matching comment cannot date a prior confirmation without the verified snapshot cutoff")
  assert.match(confirmed.status.join(" "), /unanswered.*#7.*01:01Z/iu)
  const [retry] = (await w.poll(100, { peer: true })).pickups
  assert.deepEqual(retry.lookAgain, first.lookAgain)
  assert.match(retry.message, /issuecomment-71/u)
  assert.deepEqual((await w.poll(100)).pickups, [])
  w.set(101)
  w.comments[0] = { ...w.comments[0], updated_at: at(101), body: "Approved. Hold lifted.\n<!-- ouro-drain-status -->" }
  const cleared = await w.poll(200)
  assert.deepEqual(cleared.pickups, [])
  assert.doesNotMatch(cleared.status.join(" "), /unanswered/iu)
})

for (const kind of ["claim", "answer"]) test(`a legacy look-again ${kind} retries one turn after its marked comment across quiet and deferred polls`, async () => {
  const w = await localQueue()
  w.set(0)
  w.issues[0].body = "Look again by: 2026-12-01T01:00Z"
  const [first] = (await w.poll(0)).pickups
  const reply = { id: 71, user: { login: "maintainer" }, updated_at: at(89), body: `Checked.\n${first[`${kind}Marker`]}` }
  w.comments = [reply]
  w.issues[0].updated_at = at(89)
  assert.equal((await w.poll(89)).pickupState[repo][0].commentId, 71)
  delete w.current.reviewOffers

  w.api.changedIssues = async () => ({ notModified: true })
  assert.deepEqual((await w.poll(89)).pickups, [])
  const comments = w.api.comments
  w.api.comments = async () => []
  assert.equal((await w.poll(90)).errors[0]?.code, "drains_pickup_snapshot_incomplete")
  w.api.comments = comments
  w.comments.unshift({ ...reply, id: 72, updated_at: at(91) })
  w.issues[0].updated_at = at(91)
  const peer = { peer: true }
  assert.deepEqual((await w.poll(91, peer)).pickups, [])
  w.issues[0].updated_at = w.comments[0].updated_at = at(178)
  assert.deepEqual((await w.poll(178, peer)).pickups, [])
  const due = await w.poll(179, peer)
  assert.deepEqual(due.pickups.map(event => event.lookAgain), [first.lookAgain])
  assert.deepEqual((await w.poll(179)).pickups, [])
  assert.deepEqual((await w.poll(180, peer)).pickups, [])
})

for (const copied of [true, false]) test(`a missing legacy look-again claim gets one turn from the first complete read, even with ${copied ? "a copied marker" : "an answer marker on the same comment"}`, async () => {
  const w = await localQueue()
  w.set(0)
  w.issues[0].body = "Look again by: 2026-12-01T01:00Z"
  const [first] = (await w.poll(0)).pickups
  w.comments = [{ id: 71, user: { login: "maintainer" }, updated_at: at(89), body: `Checking.\n${first.claimMarker}` }]
  w.issues[0].updated_at = at(89)
  assert.equal((await w.poll(89)).pickupState[repo][0].commentId, 71)
  delete w.current.reviewOffers
  if (copied) w.comments[0].id = 72
  else w.comments[0].body = `Checked.\n${first.answerMarker}`
  const read = w.api.comments
  w.api.comments = async () => []
  assert.equal((await w.poll(90)).errors[0]?.code, "drains_pickup_snapshot_incomplete")
  w.api.comments = read
  const peer = { peer: true }
  const upgraded = await w.poll(91, peer)
  assert.deepEqual(upgraded.pickups, [])
  assert.equal(upgraded.pickupState[repo][0].commentId, 71)
  assert.deepEqual((await w.poll(180)).pickups, [])
  w.api.changedIssues = async () => ({ notModified: true })
  const due = await w.poll(181)
  assert.deepEqual(due.pickups.map(event => event.lookAgain), [first.lookAgain])
  assert.deepEqual((await w.poll(181, peer)).pickups, [])
})

test("look-again pickup survives a lost push reply and unsaved retries, not removal or stale resume", async () => {
  const w = await localQueue()
  w.set(0)
  w.comments = [{ id: 1, user: { login: "maintainer" }, body: "Look again by: 2026-12-01T01:01Z\n<!-- ouro-drain-status -->", updated_at: at(0) }]
  await w.poll(0, receipts)
  w.afterPush = () => { throw new Error("lost reply") }
  const lost = await w.poll(1, receipts)
  assert.deepEqual(lost.pickups, [])
  assert.equal(lost.errors.length, 1)
  delete w.afterPush
  assert.deepEqual((await w.poll(2, { ...receipts, peer: true })).pickups, [])
  const [offer] = (await w.poll(2, receipts)).pickups
  assert.equal(offer.why, "look-again time passed")
  assert.deepEqual((await w.poll(3, receipts)).pickups, [offer])
  w.comments[0].body = "Still waiting.\n<!-- ouro-drain-status -->"
  w.comments[0].updated_at = at(4)
  w.set(4)
  assert.deepEqual((await w.poll(4, receipts)).pickups, [])
  assert.equal((await w.poll(5, check)).resumed, undefined)
  assert.deepEqual(await w.ack(offer.pickupId), stale)
})

for (const ordinary of [false, true]) test(`withdrawing one grouped look-again time fences the old receipt ${ordinary ? "with" : "without"} ordinary news`, async () => {
  const w = await localQueue()
  const one = "2026-12-01T01:01Z"
  const two = "2026-12-01T01:02Z"
  const revise = (minute, times) => {
    w.set(minute)
    w.comments = [{ id: 1, user: { login: "maintainer" }, updated_at: at(minute),
      body: ["<!-- ouro-drain-status -->", ...times.map(time => `Look again by: ${time}`)].join("\n") }]
  }
  if (!ordinary) revise(0, [one, two])
  await w.poll(0, receipts)
  if (ordinary) revise(2, [one, two])
  const [both] = (await w.poll(2, receipts)).pickups
  assert.deepEqual(both.lookAgain, [one, two])
  assert.deepEqual(w.current.issues[7].lookAgain, [one, two])
  revise(3, [two])
  const [remaining] = (await w.poll(3, { ...receipts, peer: true })).pickups
  assert.deepEqual(remaining?.lookAgain, [two])
  assert.equal(remaining.why, ordinary ? "new issue" : "look-again time passed")
  assert.notEqual(remaining.pickupId, both.pickupId)
  assert.deepEqual(await w.ack(both.pickupId), stale)
  assert.equal((await w.poll(3, check)).resumed, undefined)
  revise(4, [])
  const end = await w.poll(4, receipts)
  assert.deepEqual(end.pickups.map(item => [item.why, item.lookAgain]), ordinary ? [["new issue", undefined]] : [])
  assert.equal((await w.poll(4, { ...check, peer: true })).resumed, undefined)
})

test("an unresolved ordinary pickup and a later look-again review travel together until confirmed", async () => {
  const w = await localQueue()
  await w.poll(0, receipts)
  w.set(1)
  w.comments = [{ id: 1, user: { login: "maintainer" }, body: "Look again by: 2026-12-01T01:02Z\n<!-- ouro-drain-status -->", updated_at: at(1) }]
  const [first] = (await w.poll(1, receipts)).pickups
  const [combined] = (await w.poll(2, { ...receipts, peer: true })).pickups
  assert.equal(combined.why, first.why)
  assert.match(combined.message, /Also review the passed look-again time\. On each issue/u)
  assert.deepEqual(combined.lookAgain, ["2026-12-01T01:02Z"])
  assert.deepEqual(await w.ack(first.pickupId), stale)
  w.set(3)
  w.comments.push({ id: 2, user: { login: "maintainer" }, body: `Checked.\n${combined.answerMarker}`, updated_at: at(3) },
    { id: 3, user: { login: "reader" }, body: "New information", updated_at: at(3) })
  const [news] = (await w.poll(3, receipts)).pickups
  assert.equal(news.why, "comment 3 by reader")
  assert.equal(news.lookAgain, undefined, "a simultaneous receipt settled the earlier review")
})

test("confirmation after a rejected mixed pickup fences the draft and retries only the outstanding review", async t => {
  const w = await localQueue()
  await w.poll(0, receipts)
  w.set(1)
  w.comments = [{ id: 1, user: { login: "maintainer" }, body: "Look again by: 2026-12-01T01:02Z\n<!-- ouro-drain-status -->", updated_at: at(1) }]
  const [original] = (await w.poll(1, receipts)).pickups
  w.beforePush = () => { throw new Error("Mixed proposal did not land") }
  const rejected = await w.poll(2, receipts)
  assert.equal(rejected.errors.length, 1)
  assert.deepEqual(rejected.pickups, [])
  const draft = JSON.parse(readFileSync(w.paths.state))[repo].pickupAttempts[7].replacement
  assert.equal(draft.event.why, "new issue")
  assert.deepEqual(draft.event.lookAgain, ["2026-12-01T01:02Z"])
  delete w.beforePush
  w.set(3)
  w.comments.push({ id: 2, user: { login: "maintainer" }, body: `Done.\n${original.answerMarker}`, updated_at: at(3) })
  const [retry] = (await w.poll(3, receipts)).pickups
  assert.equal(retry.why, "look-again time passed")
  assert.deepEqual(retry.lookAgain, draft.event.lookAgain)
  assert.equal(retry.claimMarker.includes(draft.token), false)
  assert.equal(retry.seenAt, new Date(at(3)).toISOString())
  assert.equal(w.current.issues[7].news, undefined)
  assert.deepEqual((await w.poll(4, receipts)).pickups, [retry])
  assert.deepEqual(await w.ack(original.pickupId), stale)
  t.diagnostic(`Rejected draft: ${draft.event.why} and ${draft.event.lookAgain.join(", ")}. After confirmation: ${retry.why}, ${retry.lookAgain.join(", ")}.`)
})

test("new ordinary news cannot drop the unresolved look-again part of a shared pickup", async () => {
  const w = await localQueue()
  w.set(0)
  w.comments = [{ id: 1, user: { login: "maintainer" }, body: "Look again by: 2026-12-01T01:01Z", updated_at: at(0) }]
  await w.poll(0, receipts)
  const [review] = (await w.poll(1, receipts)).pickups
  w.set(2)
  w.comments.push({ id: 2, user: { login: "reader" }, body: "New information", updated_at: at(2) })
  const [combined] = (await w.poll(2, { ...receipts, peer: true })).pickups
  assert.equal(combined.why, "comment 2 by reader")
  assert.deepEqual(combined.lookAgain, review.lookAgain)
  assert.deepEqual(await w.ack(review.pickupId), stale)
  assert.doesNotMatch(JSON.stringify(w.current), /reader|New information/u)
})

test("a confirmed ordinary pickup does not return with a later look-again review", async () => {
  const w = await localQueue()
  await w.poll(0, receipts)
  w.set(1)
  const [first] = (await w.poll(1, receipts)).pickups
  w.set(2)
  w.comments = [{ id: 1, user: { login: "maintainer" }, body: `Look again by: 2026-12-01T01:03Z\n${first.claimMarker}`, updated_at: at(2) }]
  const confirmed = await w.poll(2, receipts)
  assert.equal(confirmed.pickupState[repo][0].status, "claimed")
  const [review] = (await w.poll(3, { ...receipts, peer: true })).pickups
  assert.equal(review.why, "look-again time passed")
  assert.equal(w.current.issues[7].news, undefined)
  w.set(4)
  w.comments = []
  assert.deepEqual((await w.poll(4, receipts)).pickups, [])
})

test("withdrawing the last unconfirmed review preserves the original claimant for the next observer", async () => {
  const { w, offer } = await pendingPickup()
  const peer = { ...receipts, peer: true }
  w.set(2)
  w.comments = [
    { id: 71, user: { login: "maintainer" }, body: `Working.\n${offer.claimMarker}`, updated_at: at(2) },
    { id: 72, user: { login: "maintainer" }, body: "Look again by: 2026-12-01T01:03Z\n<!-- ouro-drain-status -->", updated_at: at(2) },
  ]
  assert.equal((await w.poll(2, receipts)).pickupState[repo][0].status, "claimed")
  const [review] = (await w.poll(3, peer)).pickups
  assert.equal(review.why, "look-again time passed")
  assert.match(review.message, /issuecomment-71/u)
  w.comments.pop()
  w.set(4)
  assert.deepEqual((await w.poll(4, receipts)).pickups, [])
  assert.equal((await w.poll(4, { ...check, peer: true })).resumed, undefined)
  assert.deepEqual((await w.poll(5, receipts)).pickups, [])
  w.set(6)
  w.issues[0].title = "Reader revision"
  const [changed] = (await w.poll(6, peer)).pickups
  assert.match(changed.message, /existing owner.*issuecomment-71.*do not start another writer/iu)
  assert.match(changed.message, /Do not claim or start held work or work someone else owns.*post a claim/u)
  assert.equal(changed.lookAgain, undefined)
  assert.deepEqual((await w.poll(7, peer)).pickups, [changed])
  assert.deepEqual((await w.poll(7, receipts)).pickups, [])
})

test("look-again pickup backfills an older journal and cannot wake a closed issue or consume an unverified time", async () => {
  const w = await localQueue()
  w.issues = [7, 8].map(number => ({ number, title: "Review", updated_at: at(0), body: "Look again by: 2026-12-01T01:01Z" }))
  await w.poll(0)
  for (const marker of Object.values(w.current.seen)) delete marker.lookAgain
  w.api.changedIssues = async () => ({ notModified: true })
  w.issues.pop()
  const read = w.api.comments
  w.api.comments = async (_, n) => n === 7 ? [{ id: 1 }] : []
  const incomplete = await w.poll(1)
  assert.equal(incomplete.errors[0].code, "drains_pickup_snapshot_incomplete")
  assert.deepEqual(incomplete.pickups, [])
  w.api.comments = read
  const retry = await w.poll(2, { peer: true })
  assert.deepEqual(retry.pickups.map(event => [event.number, event.why]), [[7, "look-again time passed"]])
  assert.deepEqual((await w.poll(3)).pickups, [])
})

test("a shared review outside the delta waits for quota and a matching issue before admission", async () => {
  for (const problem of ["drains_rate_limited", "drains_pickup_stale"]) {
    const w = await localQueue()
    w.set(0)
    w.issues[0].body = "Look again by: 2026-12-01T01:01Z"
    await w.poll(0)
    w.api.changedIssues = async () => ({ notModified: true })
    const get = w.api.get
    let reads = 0
    w.api.get = async () => { reads++; return { body: { number: 8 } } }
    if (problem === "drains_rate_limited") w.api.quota = () => ({ remaining: 25, limit: 5000, reset: Date.parse(at(2)) / 1000, at: at(1) })
    const held = await w.poll(1)
    assert.equal(held.errors[0]?.code, problem)
    assert.equal(reads, problem === "drains_rate_limited" ? 0 : 1)
    assert.deepEqual(held.pickups, [])
    assert.equal(w.current.reviewed, undefined)
    w.api.get = get
    assert.equal((await w.poll(3)).pickups[0]?.why, "look-again time passed")
  }
})

test("an older unconfirmed journal entry without a reason still carries ordinary work alongside a review", async () => {
  const { w } = await pendingPickup()
  delete w.current.issues[7].news
  w.set(2)
  w.comments = [{ id: 1, user: { login: "maintainer" }, body: "Look again by: 2026-12-01T01:02Z\n<!-- ouro-drain-status -->", updated_at: at(2) }]
  const [mixed] = (await w.poll(2, { ...receipts, peer: true })).pickups
  assert.equal(mixed.why, "issue changed")
  assert.deepEqual(mixed.lookAgain, ["2026-12-01T01:02Z"])
  w.set(3)
  w.comments = []
  const [remaining] = (await w.poll(3, receipts)).pickups
  assert.equal(remaining.why, "issue changed")
  assert.equal(remaining.lookAgain, undefined)
})

test("a corrupt review receipt in a shared journal cannot suppress a due review", async () => {
  const w = await observers()
  const [a] = w.hosts
  w.change(1)
  const time = "2026-12-01T01:02Z"
  w.issues[0].body = `Look again by: ${time}`
  await a.poll(1)
  const original = await w.journal.read()
  for (const corrupt of [
    { reviewed: { 7: ["2026-02-30T01:02Z"] } },
    { reviewed: { 7: [time] }, reviewOffers: { 7: { [time]: "unknown" } } },
  ]) {
    assert.equal(await w.journal.swap(await w.journal.read(), { ...original, ...corrupt }), true)
    const held = await a.poll(2)
    assert.equal(held.errors[0]?.code, "drains_pickup_journal_invalid")
    assert.deepEqual(held.pickups, [])
  }
  assert.equal(await w.journal.swap(await w.journal.read(), original), true)
  assert.equal((await a.poll(3)).pickups[0]?.why, "look-again time passed")
})

test("a shared snapshot holds a disconnected edit window without advancing its last good marker", async () => {
  const w = await localQueue()
  w.set(0)
  w.edits = [bodyEdit("H0", 0)]
  await w.poll(0)
  const prior = structuredClone(w.current)
  w.set(1)
  w.issues[0].body = "Missing history"
  w.edits = [bodyEdit("H1", 1)]
  const gap = await w.poll(1)
  assert.equal(gap.errors.length, 1)
  assert.deepEqual(gap.pickups, [])
  assert.deepEqual(w.current, prior)
  w.edits.unshift(bodyEdit("H0", 0))
  assert.equal((await w.poll(2)).pickups.length, 1)
})

test("a rolling edit window can advance across null and empty issue bodies only with overlapping evidence", async () => {
  const w = await localQueue()
  w.set(0)
  w.issues[0].body = null
  w.page = { body: "" }
  w.edits = Array.from({ length: 100 }, (_, i) => bodyEdit(`old${i}`, 0))
  assert.deepEqual((await w.poll(0)).errors, [])
  w.page.body = null
  w.issues[0].body = ""
  assert.deepEqual((await w.poll(1)).pickups, [])
  delete w.page
  w.set(2)
  w.issues[0].body = "New table"
  w.edits.shift()
  w.edits.push(bodyEdit("B1", 2, true))
  const bot = await w.poll(2)
  assert.deepEqual(bot.errors, [])
  assert.deepEqual(bot.pickups, [])
  w.set(3)
  w.issues[0].body = "Lost overlap"
  w.edits = Array.from({ length: 100 }, (_, i) => bodyEdit(`new${i}`, 3, true))
  assert.equal((await w.poll(3)).errors[0]?.code, "drains_pickup_snapshot_incomplete")
})

test("a shared snapshot cannot replace the last readable journal with an oversized record", async () => {
  const w = await localQueue()
  w.set(0)
  w.comments = Array.from({ length: 15_000 }, (_, i) => ({
    id: i + 1, updated_at: at(0), body: "Existing comment", user: { login: "reader" },
  }))
  const held = await w.poll(0)
  assert.equal(held.errors[0]?.code, "drains_pickup_journal_full")
  assert.equal(w.current.seeded, false)
})

test("a shared snapshot requires the final issue state and the actual content of the edit page", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  w.actual = { ...w.issues[0], state: "closed" }
  w.page = { state: "open" }
  assert.equal((await w.poll(1)).errors.length, 1)
  delete w.actual
  w.page = { body: undefined }
  const absent = await w.poll(2)
  assert.equal(absent.errors.length, 1)
  assert.deepEqual(absent.pickups, [])
  delete w.page
  assert.equal((await w.poll(3)).pickups.length, 1)
})

test("a shared snapshot with another meaningful reply cannot reuse an earlier interrupted attempt", async () => {
  const w = await localQueue()
  w.set(0)
  await w.poll(0)
  w.set(1)
  w.comments = [{ id: 41, user: { login: "reader" }, body: "First", updated_at: at(1) }]
  let original
  w.beforePush = next => {
    original = next.issues[7].owner
    throw new Error("Interrupted before the push")
  }
  assert.deepEqual((await w.poll(1)).pickups, [])
  delete w.beforePush
  w.comments.push({ id: 42, user: { login: "reader" }, body: "Second", updated_at: at(1) })
  assert.equal((await w.poll(2)).pickups.length, 1)
  assert.notEqual(w.current.issues[7].owner, original)
})

test("a human body edit beyond a listed bot refresh is admitted only at the human revision", async () => {
  const w = await localQueue()
  w.set(0)
  await w.poll(0)
  w.set(1)
  w.issues[0].body = "Automated table"
  w.page = { updatedAt: at(2), total: 2, hasMore: false, edits: [
    { id: "bot", editedAt: at(1), editor: { login: "updates[bot]", type: "Bot" } },
    { id: "reader", editedAt: at(2), editor: { login: "reader", type: "User" } },
  ] }
  const ahead = await w.poll(1)
  w.set(2)
  w.issues[0].body = "A reader's correction"
  const current = await w.poll(2, { peer: true })
  assert.deepEqual([...ahead.pickups, ...current.pickups].map(item => item.updatedAt), [at(2)])
  assert.deepEqual((await w.poll(3)).pickups, [])
})

test("the initial inventory remembers existing comments and detects a later reply in its own second", async () => {
  const w = await localQueue()
  w.set(0)
  w.comments = [{ id: 40, user: { login: "reader" }, body: "Existing", updated_at: at(0) }]
  assert.deepEqual((await w.poll(0)).pickups, [])
  assert.deepEqual((await w.poll(1)).pickups, [])
  w.comments.push({ id: 41, user: { login: "reader" }, body: "One more detail", updated_at: at(0) })
  const same = await w.poll(2, { peer: true })
  w.set(3)
  w.comments.push({ id: 42, user: { login: "updates[bot]" }, body: "<!-- ouro-drain-status -->", updated_at: at(3) })
  const refresh = await w.poll(3)
  assert.deepEqual(same.pickups.map(item => item.why), ["comment 41 by reader"])
  assert.deepEqual(refresh.pickups, [])
})

test("an unreadable inventory boundary cannot turn existing issues into new work on retry", async () => {
  const w = await localQueue()
  w.set(0)
  w.api.comments = async () => { throw new Error("Unavailable history") }
  const failed = await w.poll(0)
  assert.equal(failed.errors.length, 1)
  assert.deepEqual(failed.pickups, [])
  w.api.comments = async () => []
  assert.deepEqual((await w.poll(1)).pickups, [])
})

test("a maintainer reopening and removing drain:done replaces the previous answer", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const [first] = (await w.poll(1)).pickups
  w.set(2)
  w.comments = [{ id: 8, user: { login: "maintainer" }, body: `Resolved.\n${first.answerMarker}`, updated_at: at(2) }]
  assert.equal((await w.poll(2)).pickupState[repo][0].status, "answered")
  w.set(3)
  w.events = [
    { id: 10, event: "reopened", actor: { login: "maintainer" }, created_at: at(3) },
    { id: 11, event: "unlabeled", actor: { login: "maintainer" }, label: { name: "drain:done" }, created_at: at(3) },
  ]
  const reopened = await w.poll(3)
  assert.deepEqual(reopened.pickups.map(item => item.why), ["reopened"])
  assert.equal(reopened.pickupState[repo][0].status, "unconfirmed")
  assert.deepEqual((await w.poll(4)).pickups, [])
})

test("alternating observers admit distinct same-second replies and cannot resume or confirm with a stale marker", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const [first] = (await w.poll(1)).pickups
  w.comments = [{ id: 41, user: { login: "reader" }, body: "More", updated_at: at(1) }]
  const [second] = (await w.poll(2, { peer: true })).pickups
  w.comments.push({ id: 42, user: { login: "reader" }, body: "Another detail", updated_at: at(1) })
  const [third] = (await w.poll(3)).pickups
  assert.equal(third?.why, "comment 42 by reader")
  assert.equal(new Set([first, second, third].map(offer => offer.claimMarker)).size, 3)
  const retried = await w.poll(4, { resume: `${repo}#7` })
  assert.deepEqual(retried.pickups, [])
  assert.deepEqual(retried.resumed, third)
  w.set(5)
  w.comments.push({ id: 45, user: { login: "maintainer" }, body: `Old claim.\n${first.claimMarker}`, updated_at: at(5) })
  assert.equal((await w.poll(5)).pickupState[repo][0].status, "unconfirmed")
  w.set(6)
  w.comments.push({ id: 46, user: { login: "maintainer" }, body: `Taking this.\n${third.claimMarker}`, updated_at: at(6) })
  assert.equal((await w.poll(6, { peer: true })).pickupState[repo][0].commentId, 46)
})

test("only a retry of the same pending evidence reuses its prepared marker", async () => {
  const w = await localQueue()
  w.set(0)
  await w.poll(0)
  w.set(1)
  w.comments = [{ id: 41, user: { login: "reader" }, body: "Original", updated_at: at(1) }]
  const proposed = []
  const checkpoints = []
  w.beforePush = next => {
    if (!next.issues[7]) return checkpoints.push(next)
    proposed.push(next.issues[7].owner)
    if (proposed.length < 3) throw new Error("Interrupted before the push")
  }
  for (const minute of [1, 2]) assert.deepEqual((await w.poll(minute)).pickups, [])
  assert.equal(checkpoints.length, 0)
  w.comments[0].body = "Corrected in the same second"
  const confirmed = await w.poll(3)
  assert.equal(confirmed.pickups.length, 1)
  assert.equal(proposed[0], proposed[1])
  assert.notEqual(proposed[1], proposed[2])
  assert.deepEqual((await w.poll(4)).pickups, [])
  assert.equal(checkpoints.length, 1)
})

test("a pending reply gets a fresh marker when another observer admits a different predecessor", async () => {
  const w = await localQueue()
  w.set(0)
  await w.poll(0)
  w.set(1)
  const reply = { id: 42, user: { login: "reader" }, body: "More details", updated_at: at(1) }
  w.comments = [reply]
  let interrupted
  w.beforePush = next => {
    interrupted = next.issues[7].owner
    throw new Error("Interrupted before the push")
  }
  assert.deepEqual((await w.poll(1)).pickups, [])
  delete w.beforePush
  w.comments = [{ ...reply, id: 41, body: "Earlier comment" }]
  assert.equal((await w.poll(2, { peer: true })).pickups[0].why, "comment 41 by reader")
  w.comments.push(reply)
  assert.equal((await w.poll(3)).pickups[0].why, "comment 42 by reader")
  assert.notEqual(w.current.issues[7].owner, interrupted)
})

test("an ignored status refresh does not change the identity of a pending comment retry", async () => {
  const w = await localQueue()
  w.set(0)
  await w.poll(0)
  w.set(1)
  w.comments = [{ id: 41, user: { login: "reader" }, body: "More details", updated_at: at(1) }]
  let interrupted
  w.beforePush = next => {
    interrupted = next.issues[7].owner
    throw new Error("Interrupted before the push")
  }
  assert.deepEqual((await w.poll(1)).pickups, [])
  delete w.beforePush
  w.set(2)
  w.comments.push({ id: 42, user: { login: "updates[bot]" }, body: "<!-- ouro-drain-status -->", updated_at: at(2) })
  const retried = await w.poll(2)
  assert.deepEqual(retried.pickups.map(item => item.why), ["comment 41 by reader"])
  assert.equal(w.current.issues[7].owner, interrupted)
})

test("a stale listing cannot backdate an interrupted admission for the same comment", async () => {
  const w = await localQueue()
  w.set(0)
  await w.poll(0)
  w.set(2)
  w.comments = [{ id: 41, user: { login: "reader" }, body: "More details", updated_at: at(1) }]
  w.beforePush = () => { throw new Error("Interrupted before the push") }
  await w.poll(2)
  delete w.beforePush
  w.set(1)
  const older = await w.poll(3)
  assert.deepEqual(older.pickups, [])
  assert.equal(older.errors.length, 1)
  w.set(2)
  assert.equal((await w.poll(4)).pickups[0].updatedAt, at(2))
})

test("invalid issue identity or duplicate listing entries cannot produce a trusted initial checkpoint", async () => {
  const issue = { number: 7, updated_at: at(1), title: "Existing" }
  for (const rows of [[{ ...issue, id: null }], [issue, issue]]) {
    const w = await localQueue()
    w.issues = rows
    const result = await w.poll(1)
    assert.equal(result.errors.length, 1)
    assert.deepEqual(result.pickups, [])
    assert.deepEqual(w.current, seed())
  }
})

test("a duplicate issue on later pages blocks recovery without discarding the winner", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const [winner] = (await w.poll(1)).pickups
  const resume = { resume: `${repo}#7` }
  w.issues.push({ ...w.issues[0] })
  const uncertain = await w.poll(2, resume)
  assert.equal(uncertain.errors[0]?.code, "drains_pickup_journal_invalid")
  assert.deepEqual(uncertain.pickups, [])
  assert.equal(uncertain.resumed, undefined)
  w.issues.pop()
  assert.deepEqual((await w.poll(3, resume)).resumed, winner)
})

test("a lost push reply followed by a failed issue read cannot release or discard the pending winner", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  w.afterPush = () => { throw new Error("Reply lost") }
  await w.poll(1)
  delete w.afterPush
  const comments = w.api.comments
  w.api.comments = async () => { throw new Error("Issue unavailable") }
  const failed = await w.poll(2)
  assert.equal(failed.errors.length, 1)
  assert.deepEqual(failed.pickups, [])
  w.api.comments = comments
  assert.equal((await w.poll(3)).pickups[0].number, 7)
  assert.deepEqual((await w.poll(4)).pickups, [])
})

test("the observer cannot publish work after a rebind during the read or a missing ref during admission", async () => {
  const w = await localQueue()
  await w.poll(0)
  const original = w.current
  w.set(1)
  const get = w.api.get
  w.api.get = async route => {
    w.configure(repo, { ...w.binding, origin: "https://github.com/example/other.git" })
    return get(route)
  }
  assert.deepEqual((await w.poll(1)).pickups, [])
  assert.equal(w.current, original)
  w.configure()
  w.api.get = get
  w.beforePush = () => { w.current = null }
  const removed = await w.poll(2)
  assert.equal(removed.errors[0]?.code, "drains_pickup_journal_invalid")
  assert.deepEqual(removed.pickups, [])
  assert.equal(w.current, null)
})

test("the shared poll never admits a comment newer than the listed issue twice", async () => {
  const w = await localQueue()
  w.set(0)
  await w.poll(0)
  w.set(1)
  w.comments = [
    { id: 40, updated_at: at(1), body: "<!-- ouro-drain-status -->", user: { login: "updates[bot]" } },
    { id: 41, updated_at: at(2), body: "Still broken", user: { login: "reader" } },
  ]
  const first = await w.poll(1)
  w.set(2)
  const second = await w.poll(2)
  assert.deepEqual([...first.pickups, ...second.pickups].map(event => [event.updatedAt, event.why]), [[at(2), "comment 41 by reader"]])
})

test("a reply or an edit in the settlement second stays eligible exactly once even across a later bot refresh", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const [offer] = (await w.poll(1)).pickups
  w.set(2)
  w.comments = [{ id: 4, body: `Fixed.\n${offer.answerMarker}`, user: { login: "maintainer" }, updated_at: at(2) }]
  assert.equal((await w.poll(2)).pickupState[repo][0].status, "answered")
  w.comments.push({ id: 41, user: { login: "reader" }, body: "New evidence", updated_at: at(2) })
  const reply = await w.poll(3)
  assert.equal(reply.pickups[0]?.why, "comment 41 by reader")
  assert.deepEqual((await w.poll(4)).pickups, [])
  w.comments[1].body = "Corrected evidence"
  w.comments.push({ id: 42, user: { login: "updates[bot]" }, body: "<!-- ouro-drain-status -->", updated_at: at(5) })
  w.set(5)
  const edit = await w.poll(5)
  assert.equal(edit.pickups[0]?.why, "comment 41 by reader")
  assert.notEqual(edit.pickups[0].claimMarker, reply.pickups[0].claimMarker)
  assert.deepEqual((await w.poll(6)).pickups, [])
})

test("a same-second maintainer reopen after a public answer supersedes the receipt once", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const [offer] = (await w.poll(1)).pickups
  w.set(2)
  w.comments = [{ id: 3, body: `Resolved.\n${offer.answerMarker}`, user: { login: "maintainer" }, updated_at: at(2) }]
  await w.poll(2)
  w.events = [{ id: 10, event: "reopened", actor: { login: "maintainer" }, created_at: at(2) }]
  const reopened = await w.poll(3)
  assert.equal(reopened.pickups[0]?.why, "reopened")
  assert.equal(reopened.pickupState[repo][0].status, "unconfirmed")
  assert.deepEqual((await w.poll(4)).pickups, [])
})

test("a stale local poll between preparation and push cannot erase the winning attempt", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  w.beforePush = async () => {
    delete w.beforePush
    w.issues = []
    assert.deepEqual((await w.poll(2)).pickups, [])
    w.set(1)
  }
  const first = await w.poll(1)
  const restart = await w.poll(3)
  assert.equal(first.pickups.length + restart.pickups.length, 1)
  assert.deepEqual((await w.poll(4)).pickups, [])
})

test("a maintainer reopen during another pickup starts a new issue change", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const [first] = (await w.poll(1)).pickups
  w.set(2)
  w.comments = [{ id: 2, user: { login: "maintainer" }, body: `Taking this.\n${first.claimMarker}`, updated_at: at(2) }]
  assert.equal((await w.poll(2)).pickupState[repo][0].status, "claimed")
  w.issues = [{ number: 8, title: "Other", created_at: at(3), updated_at: at(3) }]
  await w.poll(3)
  w.set(4)
  w.events = [{ id: 10, event: "reopened", actor: { login: "maintainer" }, created_at: at(4) }]
  const result = await w.poll(4)
  assert.equal(result.pickups[0]?.why, "reopened")
  assert.equal(result.pickupState[repo].find(issue => issue.number === 7).status, "unconfirmed")
})

test("case changes keep a pending admission through an ambiguous reply", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  w.afterPush = () => { throw new Error("lost reply") }
  await w.poll(1)
  delete w.afterPush
  w.configure("Example/Widgets")
  const changed = await w.poll(2)
  w.configure()
  const restored = await w.poll(3)
  assert.equal(changed.pickups.length + restored.pickups.length, 1)
})

test("a rebind during another drain withholds an offer until the original binding returns", async () => {
  const w = await localQueue()
  const other = [{ repo: "example/second", session: "old-runner", account: "other" }]
  w.configure(repo, w.binding, other)
  w.other = { login: "other", claimRefs: async () => ({ refs: {} }), openIssues: async () => [] }
  await w.poll(0)
  w.set(1)
  w.other.openIssues = async () => {
    w.configure(repo, { ...w.binding, origin: "https://github.com/example/different.git" }, other)
    return []
  }
  const first = await w.poll(1)
  assert.deepEqual(first.pickups, [])
  assert.equal(first.errors[0]?.repo, repo)
  w.configure()
  assert.equal((await w.poll(2)).pickups.length, 1)
})

test("a lost print is discoverable only on the original observer and does not disclose the marker in status", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const [lost] = (await w.poll(1)).pickups
  const next = await w.poll(2)
  assert.deepEqual(next.pickups, [])
  assert.deepEqual(next.pickupState[repo][0].resume, ["poll", "--resume", `${repo}#7`])
  assert.equal(JSON.stringify(next).includes(lost.claimMarker.split("\n")[1]), false)
})

test("a stale clone cannot replace an observer’s verified head after a rollback", async () => {
  const w = await observers()
  const [a, old] = w.hosts
  await a.poll(0)
  await old.poll(0)
  const stale = w.head()
  w.change(1)
  assert.equal((await a.poll(1)).pickups.length, 1)
  git("-C", w.remote, "update-ref", w.journal.ref, stale, w.head())
  a.configure(old.binding)
  const result = await a.poll(2)
  assert.equal(result.pickups.length, 0)
  assert.equal(result.errors[0]?.code, "work_journal_history_mismatch")
})

test("loss or corruption of the independent head record holds even a healthy clone", async () => {
  const w = await observers()
  const [a] = w.hosts
  await a.poll(0)
  const healthy = readFileSync(a.heads)
  const head = w.head()
  w.change(1)
  for (const text of ["{}", "{", JSON.stringify({ [repo]: { head } })]) {
    writeFileSync(a.heads, text)
    const held = await a.poll(1)
    assert.equal(held.errors[0]?.code, "drains_pickup_journal_invalid")
    assert.deepEqual(held.pickups, [])
    assert.equal(w.head(), head)
  }
  writeFileSync(a.heads, healthy)
  assert.equal((await a.poll(2)).pickups.length, 1)
})

test("a journal Git cannot sign in to or reach says so, and one it cannot read for another reason stays invalid", async () => {
  const w = await observers()
  const [host] = w.hosts
  await host.poll(0)
  let status = 401
  const packet = text => `${(text.length + 5).toString(16).padStart(4, "0")}${text}\n`
  let refs
  const server = createServer((request, response) => {
    if (status === 200 && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "application/x-git-upload-pack-advertisement" })
      return response.end(`${packet("# service=git-upload-pack")}0000${packet("version 2")}${packet("ls-refs")}${packet("fetch")}0000`)
    }
    if (status === 200 && refs !== undefined) {
      response.writeHead(200, { "Content-Type": "application/x-git-upload-pack-result" })
      return response.end(refs)
    }
    response.writeHead(status === 200 ? 500 : status, { "WWW-Authenticate": 'Basic realm="GitHub"' })
    response.end()
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  try {
    const origin = `http://127.0.0.1:${server.address().port}/shared.git`
    git("-C", host.binding.clone, "remote", "set-url", "origin", origin)
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_ASKPASS: "", SSH_ASKPASS: "" }
    const open = () => openPickupJournal({ repo, account: "maintainer", pickupJournal: { ...host.binding, origin } }, env, false, `${host.stateFile}.fresh`)
    await assert.rejects(open(), error => {
      assert.equal(error.code, "work_journal_sign_in")
      assert.match(error.message, /Sign Git in to the journal's repository.*gh auth git-credential/u)
      assert.doesNotMatch(error.message, /127\.0\.0\.1|fatal/u)
      return true
    })
    const down = error => {
      assert.equal(error.code, "work_journal_unreachable")
      assert.match(error.message, /Wait for the next poll, which tries again/u)
      assert.doesNotMatch(error.message, /127\.0\.0\.1|fatal/u)
      return true
    }
    status = 500
    await assert.rejects(open(), down)
    // The first answer is fine and the server fails on the next one, which Git reports in other words.
    status = 200
    for (refs of [undefined, "", packet("ERR Internal Server Error")]) await assert.rejects(open(), down)
    status = 404
    await assert.rejects(open(), { code: "drains_pickup_journal_invalid" })
  } finally {
    server.close()
  }
})

test("a Git that never answers is a journal out of reach, and a repository Git reaches but can't use is a damaged one", async () => {
  const w = await observers()
  const { binding } = w.hosts[0]
  let silent
  const run = (command, args, options) => args.includes(silent)
    ? Promise.resolve({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("Command failed: git"), { killed: true }) })
    : runWorkCommand(command, args, options)
  const pinned = () => openPinnedJournal(binding, card, process.env, false, () => Object.assign(new Error("invalid"), { code: "invalid" }), undefined, undefined, run)
  const { journal, current } = await pinned()
  for (silent of ["rev-parse", "ls-remote"]) await assert.rejects(pinned(), { code: "work_journal_unreachable" })
  silent = "push"
  await assert.rejects(journal.swap(current, { ...current, changed: true }), { code: "work_journal_unreachable" })
  silent = undefined

  const config = path.join(w.remote, "config")
  const healthy = readFileSync(config, "utf8")
  for (const broken of ["[broken\n", "[core]\n\trepositoryformatversion = 99\n"]) {
    writeFileSync(config, healthy + broken)
    await assert.rejects(pinned(), { code: "invalid" })
  }
  writeFileSync(config, healthy)
  // Git's own words for a far side that failed, beside those for one that ran and couldn't use the repository.
  for (const [words, code] of [
    ["ssh: connect to host example.com port 22: Connection refused\nfatal: Could not read from remote repository.", "work_journal_unreachable"],
    ["fatal: the remote end hung up unexpectedly", "work_journal_unreachable"],
    ["fatal: expected 'acknowledgments'", "work_journal_unreachable"],
    ["fatal: expected 'packfile'", "work_journal_unreachable"],
    ["fatal: protocol error: bad pack header", "work_journal_unreachable"],
    ["fatal: early EOF\nfatal: unpack-objects failed", "work_journal_unreachable"],
    ["fatal: the remote end hung up unexpectedly\nfatal: early EOF\nfatal: index-pack failed", "work_journal_unreachable"],
    ["fatal: early EOF\nfatal: the remote end hung up unexpectedly", "work_journal_unreachable"],
    ["remote: fatal: bad object 1234\nfatal: expected 'packfile'", undefined],
    ["remote: fatal: bad object 1234\nfatal: protocol error: bad pack header", undefined],
    ["remote: aborting due to possible repository corruption on the remote side.\nfatal: early EOF\nfatal: unpack-objects failed", undefined],
    ["remote: aborting due to possible repository corruption on the remote side.\nfatal: protocol error: bad pack header", undefined],
    ["remote: fatal: loose object 1234 is corrupt\nfatal: early EOF\nfatal: unpack-objects failed", undefined],
    ["remote: fatal error in commit_refs\nerror: failed to push some refs to 'https://example.com/shared.git'", "work_journal_unreachable"],
    ["fatal: unexpected line in packed-refs: broken\nfatal: expected flush after ref listing", undefined],
    ["remote: fatal: bad tree object\nfatal: the remote end hung up unexpectedly", undefined],
  ]) assert.equal(journalGitFailure(Object.assign(new Error(`Retry: ${words}`), { code: "work_journal_git_failed" }))?.code, code, words)

  renameSync(path.join(w.remote, "HEAD"), path.join(w.remote, "HEAD.gone"))
  await assert.rejects(journal.swap(current, { ...current, changed: true }), { code: "work_journal_git_failed" })
  await assert.rejects(pinned(), { code: "invalid" })
})

test("an open journal says why a push to it failed", async () => {
  const w = await observers()
  const { binding } = w.hosts[0]
  const { journal, current } = await openPinnedJournal(binding, card, process.env, false, () => new Error("invalid"))
  const pushSaying = async words => {
    writeFileSync(path.join(w.remote, "hooks", "pre-receive"), `#!/bin/sh\necho '${words}' >&2\nexit 1\n`, { mode: 0o755 })
    return journal.swap(current, { ...current, changed: true }).then(assert.fail, error => error)
  }
  for (const [words, code] of [["The requested URL returned error: 403", "work_journal_sign_in"], ["Internal Server Error", "work_journal_unreachable"]]) {
    const error = await pushSaying(words)
    assert.equal(error.code, code)
    assert.doesNotMatch(error.message, /403|Internal|remote:/u)
  }
  assert.equal((await pushSaying("a rule refuses this")).code, "work_journal_push_unconfirmed")
})

test("a push and a pre-dispatch check each report a missing Git sign-in or an outage without offering work", async () => {
  const w = await localQueue()
  await w.poll(0)
  const refused = (code, text) => Object.assign(new Error(text), { code })
  const reports = (result, [code, words]) => {
    assert.deepEqual(result.pickups, [])
    assert.deepEqual(result.errors.map(error => error.code), [code])
    assert.match(result.errors[0].error, words)
    assert.doesNotMatch(JSON.stringify(result), /secret/u)
  }
  const signIn = ["work_journal_sign_in", /Sign Git in to the journal's repository/u]
  const outage = ["work_journal_unreachable", /Git got no usable answer from the journal's repository/u]
  const access = status => `fatal: unable to access 'https://secret@github.com/example/shared.git/': The requested URL returned error: ${status}`
  w.set(1)
  const pushing = status => async (...args) => {
    const opened = await w.openPickup(...args)
    return { ...opened, journal: { ...opened.journal, swap: async () => { throw refused("work_journal_push_unconfirmed", access(status)) } } }
  }
  reports(await w.poll(1, { open: pushing(403) }), signIn)
  reports(await w.poll(1, { open: pushing(500) }), outage)
  const damaged = await w.poll(2, { open: async () => { throw refused("work_journal_git_failed", "fatal: bad object secret") } })
  assert.deepEqual(damaged.errors.map(error => error.code), ["drains_pickup_journal_invalid"])

  const [pickup] = (await w.poll(3, receipts)).pickups
  assert.deepEqual(await w.ack(pickup.pickupId), saved)
  const reading = words => async () => { throw journalGitFailure(refused("work_journal_git_failed", words)) }
  reports(await w.poll(4, { ...check, open: reading("fatal: could not read Username for 'https://secret@github.com': terminal prompts disabled") }), signIn)
  reports(await w.poll(4, { ...check, open: reading(access(500)) }), outage)
  assert.equal((await w.poll(5, check)).resumed?.pickupId, pickup.pickupId, "the saved pickup is still there once Git answers")
})

test("a delayed reader cannot skip the checkpoint a concurrent local poll recorded", async () => {
  const w = await observers()
  const [a, b] = w.hosts
  await a.poll(0)
  const { openPickupJournal } = await import("../../../../../plugins/desk/mcp/src/runtime/issue-pickup.js")
  const delayed = await openPickupJournal({ repo, account: "maintainer", pickupJournal: a.binding }, process.env, true, a.stateFile)
  w.change(1)
  assert.equal((await a.poll(1)).pickups.length, 1)
  w.change(2, "A newer request")
  assert.equal((await b.poll(2)).pickups.length, 1)
  await assert.rejects(delayed.journal.read(), { code: "work_journal_history_mismatch" })
  assert.deepEqual((await a.poll(3)).pickups, [])
  assert.equal((await delayed.journal.read()).issues[7].updatedAt, at(2))
})

test("a pending owner without the matching issue change fingerprint cannot recover work", async () => {
  const w = await observers()
  const [a] = w.hosts
  await a.poll(0)
  w.change(1)
  assert.equal((await a.poll(1)).pickups.length, 1)
  const head = await w.journal.read()
  for (const change of ["a".repeat(64), undefined]) {
    const damaged = structuredClone(head)
    damaged.seen[7].change = change
    assert.equal(await w.journal.swap(await w.journal.read(), damaged), true)
    const result = await a.run(2, "poll", "--resume", `${repo}#7`)
    assert.equal(result.errors[0]?.code, "drains_pickup_journal_invalid")
    assert.equal(result.resumed, undefined)
  }
  assert.equal(await w.journal.swap(await w.journal.read(), head), true)
  assert.equal((await a.run(3, "poll", "--resume", `${repo}#7`)).resumed.number, 7)
})

test("a rollback after a successful push withholds the pickup until the verified head returns", async () => {
  const w = await observers()
  const [a] = w.hosts
  await a.poll(0)
  const base = w.head()
  let admitted
  w.change(1)
  const { openPickupJournal } = await import("../../../../../plugins/desk/mcp/src/runtime/issue-pickup.js")
  const lost = await a.pollWith(1, async (...args) => {
    const opened = await openPickupJournal(...args)
    const swap = opened.journal.swap
    opened.journal.swap = async (...records) => {
      const won = await swap(...records)
      admitted = w.head()
      git("-C", w.remote, "update-ref", w.journal.ref, base, admitted)
      return won
    }
    return opened
  })
  assert.equal(lost.errors[0]?.code, "work_journal_history_mismatch")
  assert.deepEqual(lost.pickups, [])
  git("-C", w.remote, "update-ref", w.journal.ref, admitted, base)
  assert.equal((await a.poll(2)).pickups.length, 1)
  assert.deepEqual((await a.poll(3)).pickups, [])
})

test("a config change during final Git verification withholds a confirmed admission until restored", async () => {
  const w = await observers()
  const [a] = w.hosts
  await a.poll(0)
  w.change(1)
  const { openPickupJournal } = await import("../../../../../plugins/desk/mcp/src/runtime/issue-pickup.js")
  let reads = 0
  const held = await a.pollWith(1, async (...args) => {
    const opened = await openPickupJournal(...args)
    if (++reads === 2) a.configure({ ...a.binding, clone: w.hosts[1].binding.clone })
    return opened
  })
  assert.equal(held.errors[0]?.code, "drains_pickup_journal_invalid")
  assert.deepEqual(held.pickups, [])
  a.configure()
  assert.equal((await a.poll(2)).pickups.length, 1)
})

test("a new commit containing the original seed cannot reset an established observer", async () => {
  const w = await observers()
  const [a] = w.hosts
  await a.poll(0)
  w.change(1)
  assert.equal((await a.poll(1)).pickups.length, 1)
  assert.equal(await w.journal.swap(await w.journal.read(), seed()), true)
  const reset = await a.poll(2)
  assert.equal(reset.errors[0]?.code, "drains_pickup_journal_invalid")
  assert.deepEqual(reset.pickups, [])
})

test("a merge with a stale tree cannot restore a prior journal record", async () => {
  const w = await observers()
  const [a] = w.hosts
  await a.poll(0)
  const stale = w.head()
  w.change(1)
  assert.equal((await a.poll(1)).pickups.length, 1)
  const head = w.head()
  const commit = (...args) => git("-C", w.remote, "-c", "user.name=Example", "-c", "user.email=test@example.invalid", "commit-tree", `${stale}^{tree}`, ...args, "-m", "Stale tree")
  const fork = commit("-p", stale)
  git("-C", w.remote, "update-ref", w.journal.ref, commit("-p", head, "-p", fork), head)
  const result = await a.poll(2)
  assert.equal(result.pickups.length, 0)
  assert.equal(result.errors[0]?.code, "work_journal_history_mismatch")
})

test("after lost stdout only the winner can explicitly resume the same pickup, until issue-side confirmation", async () => {
  const w = await observers()
  const [a, b] = w.hosts
  await a.poll(0)
  w.change(1)
  const [lost] = (await a.poll(1)).pickups
  assert.deepEqual((await a.poll(2)).pickups, [])
  const resume = host => host.run(3, "poll", "--resume", "Example/Widgets#7")
  const peer = await resume(b)
  assert.equal(peer.resumed, undefined)
  assert.equal(peer.pickupState[repo][0].resume, undefined)
  const result = await resume(a)
  assert.deepEqual(result.pickups, [])
  assert.equal(result.resumed.claimMarker, lost.claimMarker)
  assert.equal(result.pickupState[repo][0].status, "unconfirmed")
  w.comments = [{ id: 71, user: { login: "maintainer" }, updated_at: at(4), body: `Taking this.\n${result.resumed.claimMarker}` }]
  w.change(4)
  const confirmed = await a.run(4, "poll", "--resume", `${repo}#7`)
  assert.equal(confirmed.resumed, undefined)
  assert.equal(confirmed.pickupState[repo][0].status, "claimed")
})

test("shared poll admits one observer, waits for its issue-side claim, and admits a later edit and reopen", async () => {
  const w = await observers()
  const [a, b] = w.hosts
  const race = async minute => {
    const results = await Promise.all([a.poll(minute), b.poll(minute)])
    assert.deepEqual(results.flatMap(result => result.wakes), [])
    return results.flatMap(result => result.pickups)
  }
  assert.deepEqual(await race(0), [])
  w.change(1)
  const offers = await race(1)
  assert.equal(offers.length, 1)
  const [offer] = offers
  assert.equal(offer.number, 7)
  assert.equal((await a.run(1, "ack", "--repo", repo, "--wake", "stale", "--session=previous")).changed, false)
  assert.deepEqual(await race(2), [])
  const check = async (minute, status) => {
    const poll = await a.poll(minute)
    assert.deepEqual(poll.pickups, [])
    assert.equal(poll.pickupState[repo][0].status, status)
  }
  await check(3, "unconfirmed")
  const comment = (id, login, when, marker) => ({ id, user: { login }, body: `I am fixing this.\n${marker}`, created_at: at(when), updated_at: at(when) })
  w.comments = [comment(1, "maintainer", 0, offer.claimMarker), comment(2, "maintainer", 4, "<!-- ouro-drain-status -->"),
    comment(3, "updates[bot]", 4, offer.claimMarker)]
  w.change(4)
  await check(4, "unconfirmed")
  w.comments.push(comment(4, "maintainer", 5, offer.claimMarker))
  w.change(5)
  await check(5, "claimed")
  w.change(6, "Fix both handles")
  const edited = await race(6)
  assert.equal(edited.length, 1)
  w.comments.push(comment(5, "maintainer", 7, offer.answerMarker))
  w.change(7, "Fix both handles")
  await check(7, "unconfirmed")
  w.comments.push(comment(6, "maintainer", 8, edited[0].answerMarker))
  w.change(8, "Fix both handles")
  await check(8, "answered")
  w.issues = []
  await a.poll(9)
  w.events = [{ id: 10, event: "reopened", created_at: at(10), actor: { login: "reader" } }]
  w.change(10, "Fix both handles")
  assert.equal((await race(10)).length, 1)
})

test("an unconfirmed journal push is recoverable once, only by the admitted observer", async () => {
  const w = await observers()
  const [a, b] = w.hosts
  await Promise.all([a.poll(0), b.poll(0)])
  w.change(1)
  const { openPickupJournal } = await import("../../../../../plugins/desk/mcp/src/runtime/issue-pickup.js")
  const failed = await a.pollWith(1, async (...args) => {
    const opened = await openPickupJournal(...args)
    const swap = opened.journal.swap
    opened.journal.swap = async (...values) => {
      assert.equal(await swap(...values), true)
      throw new Error("lost confirmation")
    }
    return opened
  })
  assert.equal(failed.errors.length, 1)
  assert.deepEqual(failed.pickups, [])
  assert.deepEqual((await b.poll(2)).pickups, [])
  const retried = await Promise.all([a.poll(3), a.poll(3)])
  assert.equal(retried.flatMap(result => result.pickups).length, 1)
  assert.deepEqual((await a.poll(4)).pickups, [])
})

test("a missing or rolled-back journal cannot admit a change, even with a fresh clone pinned past the rollback", async () => {
  const w = await observers()
  const [a, b, fresh] = w.hosts
  await a.poll(0)
  w.change(1)
  assert.equal((await a.poll(1)).pickups.length, 1)
  const tip = w.head()
  fresh.configure({ ...fresh.binding, trustedCommit: tip })
  w.change(2, "New request")
  const held = async host => {
    const result = await host.poll(2)
    assert.equal(result.errors.length, 1)
    assert.deepEqual(result.pickups, [])
    assert.deepEqual(result.wakes, [])
  }
  git("-C", w.remote, "update-ref", w.journal.ref, w.initialCommit, tip)
  await Promise.all([held(a), held(fresh)])
  const fork = git("-C", w.remote, "-c", "user.name=Example", "-c", "user.email=test@example.invalid", "commit-tree", `${tip}^{tree}`, "-p", w.initialCommit, "-m", "Different descendant")
  git("-C", w.remote, "update-ref", w.journal.ref, fork, w.initialCommit)
  await held(a)
  git("-C", w.remote, "update-ref", "-d", w.journal.ref, fork)
  await held(b)
  assert.equal(await w.journal.read(), null)
  const { trustedCommit, ...untrusted } = fresh.binding
  const parse = entry => parseDrainConfig(JSON.stringify({ drains: [{ repo, account: "maintainer", ...entry }] }))
  assert.throws(() => parse({ pickupJournal: fresh.binding, account: undefined }), /account/u)
  assert.throws(() => parse({ pickupJournal: untrusted }), /trustedCommit/u)
  assert.throws(() => parse({ pickupJournal: fresh.binding, session: "worker" }), /session/u)
})

test("shared pickup keeps the cadence and callback boundary, checks same-second receipts and reads a final answer after closure", async () => {
  const dir = await mkTempRoot("pickup-changes-")
  const paths = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  const pickupJournal = { clone: dir, origin: "https://github.com/example/shared.git", initialCommit: "a".repeat(40), trustedCommit: "a".repeat(40) }
  writeFileSync(paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", everySeconds: 60, pickupJournal }] }))
  let current = seed()
  const openPickup = async () => ({ current, policy: "policy", journal: {
    read: async () => current,
    swap: async (before, after) => { assert.equal(before, current); current = after; return true },
  } })
  let issues = []
  let comments = []
  const api = snapshotApi({ get issues() { return issues }, get comments() { return comments }, events: [] })
  const poll = (minute, extra = 0) => pollDrains({ paths, now: Date.parse(at(minute)) + extra, openPickup, connect: async () => api })
  await poll(0)
  issues = [{ number: 7, updated_at: at(1), title: "A" }]
  assert.deepEqual((await poll(0, 49_000)).pickups, [])
  const [first] = (await poll(1)).pickups
  assert.equal(first.number, 7)
  assert.equal(ackWake({ paths, repo, wake: "old", error: "session archived", now: Date.parse(at(1)) }).changed, false)
  const answer = (when, marker) => ({ id: 8, user: { login: "maintainer" }, body: `This works now.\n${marker}`, updated_at: at(when) })
  comments = [answer(1, first.claimMarker)]
  assert.equal((await poll(2)).pickupState[repo][0].status, "claimed")
  issues = [{ ...issues[0], title: "B", updated_at: at(3) }]
  api.login = "wrong"
  const refused = await poll(3)
  assert.equal(refused.errors[0].code, "drains_pickup_account")
  assert.deepEqual(refused.pickups, [])
  api.login = "maintainer"
  const [second] = (await poll(4)).pickups
  issues = [{ ...issues[0], title: "C" }]
  const [third] = (await poll(5)).pickups
  assert.equal(third?.title, "C", "a second title edit can share the previous edit’s timestamp")
  assert.notEqual(third.answerMarker, second.answerMarker)
  comments = [answer(6, third.answerMarker)]
  issues = []
  const closed = await poll(6)
  assert.deepEqual(closed.pickups, [])
  assert.equal(closed.pickupState[repo][0].status, "answered")
})

async function savedPickup() {
  const { w, offer } = await pendingPickup()
  assert.deepEqual(await w.ack(offer.pickupId), saved)
  const during = change => {
    const get = w.api.get
    w.api.get = async route => {
      w.api.get = get
      const read = await get(route)
      await change()
      return read
    }
  }
  const refuses = async (minute, code, reason) => {
    const prior = readFileSync(w.paths.state)
    const result = await w.poll(minute, check)
    assert.equal(result.errors[0]?.code, code)
    assert.match(result.errors[0].error, reason)
    assert.equal(result.resumeNote, result.errors[0].error)
    assert.equal(result.resumed, undefined)
    assert.deepEqual(result.pickups, [])
    assert.deepEqual(readFileSync(w.paths.state), prior)
  }
  return { w, offer, during, refuses }
}

test("another issue's update and an ordinary poll during a targeted check leave a saved pickup valid", async () => {
  const { w, offer, during } = await savedPickup()
  const before = w.current
  during(async () => {
    w.issues.push({ ...w.issues[0], number: 8, title: "Another request", updated_at: at(2) })
    assert.deepEqual((await w.poll(2, receipts)).pickups.map(item => item.number), [8])
  })
  const checked = await w.poll(3, check)
  assert.notDeepEqual(w.current, before)
  assert.deepEqual(checked.errors, [])
  assert.deepEqual(checked.resumed, offer)
  during(() => w.poll(4, receipts))
  assert.deepEqual((await w.poll(5, check)).resumed, offer)
})

test("a saved pickup whose issue closed stays listed and says why it cannot be dispatched, until a reopen offers new work", async () => {
  const { w, offer, refuses } = await savedPickup()
  const [issue] = w.issues
  w.issues = []
  w.actual = { ...issue, state: "closed", closed_at: at(2), updated_at: at(2) }
  const ordinary = await w.poll(2, receipts)
  assert.deepEqual(ordinary.errors, [])
  assert.equal(ordinary.pickupState[repo][0].status, "unconfirmed")
  assert.equal(ordinary.pickupState[repo][0].runnerSave, "saved")
  await refuses(3, "drains_pickup_obsolete", /closed or gone, so there is nothing to dispatch.*If it reopens.*Keep the saved operation/u)
  delete w.actual
  w.issues = [{ ...issue, updated_at: at(4) }]
  w.events = [{ id: 1, event: "reopened", created_at: at(4), actor: { login: "reader" } }]
  const [reopened] = (await w.poll(4, receipts)).pickups
  assert.notEqual(reopened.pickupId, offer.pickupId)
})

test("a targeted check names a change to its own pickup while the check runs", async () => {
  for (const change of [
    w => {
      w.issues[0] = { ...w.issues[0], title: "A different request", updated_at: at(2) }
      return w.poll(2, { ...receipts, peer: true })
    },
    w => w.configure(repo, { ...w.binding, clone: `${w.binding.clone}/other` }),
  ]) {
    const { w } = await savedPickup()
    await w.poll(1, { ...receipts, peer: true })
    let reads = 0
    const result = await w.poll(3, { ...check, open: async () => {
      if (++reads === 2) await change(w)
      return w.openPickup()
    } })
    assert.equal(result.errors[0]?.code, "drains_pickup_moved")
    assert.match(result.resumeNote, /changed during the check\. Check it again/u)
    assert.equal(result.resumed, undefined)
  }
})

test("a targeted check tells a replaced, changed or unsaved pickup from different settings", async () => {
  const replaced = await savedPickup()
  replaced.w.issues[0] = { ...replaced.w.issues[0], title: "A different request", updated_at: at(2) }
  assert.equal((await replaced.w.poll(2, { ...receipts, peer: true })).pickups.length, 1)
  await replaced.refuses(3, "drains_pickup_obsolete", /newer change or a claim replaced this pickup.*ordinary poll --pickup-receipts/u)
  await replaced.w.poll(4, receipts)
  await replaced.refuses(5, "drains_pickup_not_saved", /no saved pickup.*ordinary poll --pickup-receipts/u)

  const raced = await savedPickup()
  raced.w.issues[0] = { ...raced.w.issues[0], title: "A different request", updated_at: at(2) }
  raced.w.beforePush = async () => {
    delete raced.w.beforePush
    await raced.w.poll(2, { ...receipts, peer: true })
  }
  await raced.w.poll(2, receipts)
  await raced.refuses(3, "drains_pickup_obsolete", /newer change or a claim replaced this pickup/u)

  const changed = await savedPickup()
  changed.w.current = structuredClone(changed.w.current)
  changed.w.current.seen[7].change = "a".repeat(64)
  await changed.refuses(2, "drains_pickup_obsolete", /issue changed after this pickup was offered/u)

  const settings = await savedPickup()
  settings.w.configure(repo, { ...settings.w.binding, trustedCommit: "b".repeat(40) })
  await settings.refuses(2, "drains_pickup_changed", /settings are missing or differ.*Restore the original config/u)
  settings.w.configure("example/other")
  await settings.refuses(2, "drains_pickup_changed", /Restore the original config.*before any other poll/u)
  settings.w.configure()
  assert.deepEqual((await settings.w.poll(3, check)).resumed, settings.offer)
})

test("a targeted check gives a sign-in failure its next step and keeps private error text out of its reason", async () => {
  const { w, refuses } = await savedPickup()
  w.api.get = async () => { throw Object.assign(new Error("Sign in the GitHub CLI"), { code: "drains_sign_in_the_github_cli" }) }
  await refuses(2, "drains_sign_in_the_github_cli", /verified\. Sign in the GitHub CLI\. Keep the saved operation\.$/u)
  w.api.get = async () => { throw new Error("private diagnostic") }
  await refuses(2, "drains_pickup_unverified", /^No pickup for example\/widgets#7 was verified\. Check it again: GitHub, Git or a local file failed during the check\. Its own words are left out because they may be private\. Keep the saved operation\.$/u)
})

test("a targeted check refuses a pickup whose close a poll records after the last journal read", async () => {
  const { w } = await savedPickup()
  let reads = 0
  const result = await w.poll(3, { ...check, open: async () => {
    const opened = await w.openPickup()
    if (++reads === 2) {
      const [issue] = w.issues
      w.issues = []
      w.actual = { ...issue, state: "closed", closed_at: at(2), updated_at: at(2) }
      await w.poll(2, receipts)
    }
    return opened
  } })
  assert.equal(result.errors[0]?.code, "drains_pickup_moved")
  assert.equal(result.resumed, undefined)
})
