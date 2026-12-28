import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { createWorkJournal } from "../../../../../plugins/desk/mcp/src/factory/work-journal.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { ackWake, connectGithub, drainsHome, parseDrainConfig, pollDrains, wakeId } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"
import { readPickupReceipt } from "../../../../../plugins/desk/mcp/src/runtime/issue-pickup.js"

const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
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
    seedListing: async (_, from) => {
      const issues = listing(!from && w.firstListing ? w.firstListing : w.issues)
      const observed = issues.length ? new Date(Math.max(...issues.map(issue => Date.parse(issue.updated_at))) + 1000).toISOString() : at(-1)
      const through = from ? new Date(Math.max(Date.parse(from), Date.parse(observed))).toISOString() : w.window?.through ?? observed
      return { issues, from: from ?? w.window?.from ?? observed, through }
    },
    get: async route => ({ body: current(Number(route.split("/").at(-1))) }),
    comments: async (_, number) => comments(number).map(c => ({ created_at: c.updated_at, ...c })),
    issueEvents: async (_, number) => number === 7 ? structuredClone(w.events) : [],
    timeline: async () => [],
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
  w.poll = (minute, { peer, resume, pickupReceipts, open = openPickup } = {}) => pollDrains({ paths: peer ? { ...paths, state: `${paths.state}.peer` } : paths, resume, pickupReceipts, now: Date.parse(at(minute)), openPickup: open, ackCommand: ["node", script],
    connect: async account => account === "other" ? w.other : api })
  return w
}

const receipts = { pickupReceipts: true }
const check = { ...receipts, resume: `${repo}#7` }
const saved = { ok: true, changed: true, reason: "saved" }
const repeated = { ok: true, changed: false, reason: "already_saved" }
const stale = { ok: false, changed: false, reason: "stale_or_wrong_observer" }
const held = { ok: false, changed: false, reason: "unverified" }

for (const order of ["incomplete first", "refusal first", "incomplete only"]) test(`shared GH_TOKEN pickup: ${order}`, async () => {
  const w = await localQueue()
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", useGhToken: true, pickupJournal: w.binding }] }))
  await w.poll(0, receipts)
  const baseline = structuredClone(w.current)
  const numbers = order === "refusal first" ? [2, 1, 3] : [1, 2, 3]
  w.issues = numbers.map(number => ({ number, title: `Issue ${number}`, state: "open", created_at: at(1), updated_at: at(1), comments: number === 3 ? 0 : 1 }))
  const comments = w.api.comments
  w.api.comments = async (repo, number, ...args) => {
    if (number === 2 && order !== "incomplete only") throw Object.assign(new Error("GitHub refused the token"), { code: "drains_gh_token_refused" })
    return comments(repo, number, ...args)
  }
  const out = await w.poll(1, receipts)
  if (order === "incomplete only") assert.deepEqual(out.pickups.map(offer => offer.number), [3])
  else {
    assert.deepEqual(out.pickups, [])
    assert.equal(out.errors[0].code, "drains_gh_token_refused")
    assert.deepEqual(w.current, baseline)
    w.api.comments = comments
    w.issues = w.issues.map(issue => ({ ...issue, comments: 0 }))
    const retry = await w.poll(2, receipts)
    assert.deepEqual(retry.pickups.map(offer => offer.number).sort(), [1, 2, 3])
  }
})

test("a timed-out pickup verification leaves the first offer available to the next poll", async t => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const verifying = Promise.withResolvers()
  let opened = 0
  const open = async () => {
    if (++opened === 1) return w.openPickup()
    verifying.resolve()
    return new Promise(() => {})
  }
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const result = w.poll(1, { open })
  await verifying.promise
  const checkpoint = JSON.parse(readFileSync(w.paths.state))[repo]
  assert.equal(checkpoint.seen[7]?.updatedAt, at(1))
  assert.equal(checkpoint.pickupAttempts[7].offered, undefined)
  t.mock.timers.tick(45_000)
  assert.deepEqual((await result).pickups, [])
  const retry = await w.poll(2)
  assert.equal(retry.pickups[0].number, 7)
  assert.deepEqual((await w.poll(3)).pickups, [])
})

test("two stalled repositories cannot use the time needed to verify a shared pickup", async t => {
  const w = await localQueue()
  w.configure(repo, w.binding, ["one", "two"].map(session => ({ session, repo: `example/${session}`, account: "other" })))
  w.other = { login: "other", openIssues: async () => [] }
  await w.poll(0, receipts)
  w.set(1)
  const [offer] = (await w.poll(1, receipts)).pickups
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(at(2)) })
  const delay = () => new Promise(resolve => setTimeout(resolve, 6_000))
  const list = w.api.openIssues
  w.api.openIssues = async () => { await delay(); return list() }
  w.other.openIssues = async () => new Promise(() => {})
  let opened = 0
  let result
  const run = pollDrains({ paths: w.paths, now: Date.now(), clock: Date.now, ...receipts,
    openPickup: async () => { if (++opened === 2) await delay(); return w.openPickup() },
    connect: async account => account === "other" ? w.other : w.api,
  }).then(value => { result = value })
  for (let elapsed = 0; elapsed <= 90_000 && !result; elapsed += 2_000) {
    await new Promise(setImmediate)
    t.mock.timers.tick(2_000)
  }
  await run
  assert.deepEqual(result.pickups, [offer])
  assert.ok(result.errors.some(error => error.repo === "example/one" && error.code === "drains_poll_timeout"))
})

test("a named checkpoint cannot replace a damaged shared observer while another repository waits", async () => {
  const w = await localQueue()
  await w.poll(0, receipts)
  w.configure(repo, w.binding, [{ repo: "example/other", session: "named", account: "other" }])
  w.other = { login: "other", openIssues: async () => {
    writeFileSync(w.paths.state, "{")
    return []
  } }
  const result = await w.poll(1, receipts)
  assert.equal(readFileSync(w.paths.state, "utf8"), "{")
  assert.deepEqual(result.pickups, [])
})

async function pendingPickup() {
  const w = await localQueue()
  await w.poll(0, receipts)
  w.set(1)
  const [offer] = (await w.poll(1, receipts)).pickups
  assert.match(offer.pickupId, /^pickup-/u)
  return { w, offer }
}

test("receipt polls recover dropped stdout twice and stop only after the winning runner saves", async () => {
  const { w, offer } = await pendingPickup()
  w.api.changedIssues = async () => ({ notModified: true })
  const before = structuredClone(w.current)
  assert.deepEqual((await w.poll(2)).pickups, [])
  assert.deepEqual((await w.poll(3, { ...receipts, peer: true })).pickups, [])
  for (const minute of [4, 5]) {
    const retry = await w.poll(minute, receipts)
    assert.deepEqual(retry.pickups, [offer])
    assert.equal(retry.pickupState[repo][0].runnerSave, "pending")
    assert.match(retry.status.join(" "), /1 waiting for runner save/u)
  }
  assert.deepEqual((await w.poll(6, check)).resumed, offer)
  assert.deepEqual(await w.ack(offer.pickupId, { error: "delivery failed" }), held)
  assert.deepEqual(await w.ack(offer.pickupId, { session: "old" }), held)
  assert.deepEqual(await w.ack(offer.pickupId), saved)
  const stored = readFileSync(w.paths.state)
  assert.deepEqual(await w.ack(offer.pickupId), repeated)
  assert.deepEqual(readFileSync(w.paths.state), stored)
  assert.deepEqual(w.current, before)
  const quiet = await w.poll(7, receipts)
  assert.deepEqual(quiet.pickups, [])
  assert.equal(quiet.pickupState[repo][0].runnerSave, "saved")
  assert.equal(quiet.pickupState[repo][0].status, "unconfirmed")
  assert.match(quiet.status.join(" "), /1 saved by runner/u)
  assert.deepEqual((await w.poll(8, check)).resumed, offer)
  assert.deepEqual((await w.poll(9, { resume: check.resume })).resumed, offer)
})

test("an already printed pre-receipt offer stays manual after upgrade", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const [legacy] = (await w.poll(1)).pickups
  assert.equal(legacy.pickupId, undefined)
  const upgraded = await w.poll(2, receipts)
  assert.deepEqual(upgraded.pickups, [])
  assert.deepEqual(upgraded.pickupState[repo][0].resume, ["poll", "--resume", check.resume])
  assert.equal((await w.poll(3, check)).resumed, undefined)
  assert.deepEqual((await w.poll(4, { resume: check.resume })).resumed, legacy)
})

test("a rejected replacement keeps the exact unsaved winner across repeated edits and contention", async () => {
  const { w, offer } = await pendingPickup()
  const original = structuredClone(w.issues)
  const admitted = structuredClone(w.current)
  w.beforePush = next => {
    if (next.issues[7].owner !== admitted.issues[7].owner) throw new Error("Interrupted before admission")
  }
  for (const minute of [2, 3, 4]) {
    w.issues[0].title = `Proposal ${minute}`
    assert.deepEqual((await w.poll(minute, receipts)).pickups, [])
  }
  assert.deepEqual(w.current, admitted)
  const outstanding = JSON.stringify(JSON.parse(readFileSync(w.paths.state))[repo].pickupAttempts)
  assert.doesNotMatch(outstanding, /Proposal [23]/u)
  w.issues = original
  assert.deepEqual((await w.poll(5, check)).resumed, offer)
  assert.deepEqual((await w.poll(6, receipts)).pickups, [offer])
  w.issues[0].title = "Racing proposal"
  w.beforePush = next => {
    if (next.issues[7].owner !== admitted.issues[7].owner) w.current = structuredClone(w.current)
  }
  assert.deepEqual((await w.poll(7, receipts)).pickups, [])
  delete w.beforePush
  w.issues[0].title = offer.title
  assert.deepEqual((await w.poll(8, receipts)).pickups, [offer])
  assert.deepEqual(await w.ack(offer.pickupId), saved)
  assert.deepEqual((await w.poll(9, check)).resumed, offer)
})

test("a replacement admitted before a lost reply recovers its prepared identity, never the predecessor", async () => {
  const { w, offer } = await pendingPickup()
  w.issues[0].title = "Second change"
  w.beforePush = () => { throw new Error("Not yet admitted") }
  await w.poll(2, receipts)
  delete w.beforePush
  w.afterPush = () => { throw new Error("Reply lost after admission") }
  assert.deepEqual((await w.poll(3, receipts)).pickups, [])
  delete w.afterPush
  const admitted = structuredClone(w.current)
  assert.deepEqual(await w.ack(offer.pickupId), stale)
  assert.equal((await w.poll(4, check)).resumed, undefined)
  const [next] = (await w.poll(5, receipts)).pickups
  assert.equal(next.title, "Second change")
  assert.equal(next.seenAt, new Date(at(2)).toISOString())
  assert.notEqual(next.pickupId, offer.pickupId)
  assert.deepEqual((await w.poll(6, receipts)).pickups, [next])
  assert.deepEqual(w.current, admitted)
  assert.deepEqual(await w.ack(next.pickupId), saved)
})

test("overlapping local proposals cannot overwrite the admitted token even when the Git reply times out", async () => {
  for (const lostReply of [false, true]) {
    const { w, offer } = await pendingPickup()
    const prepared = Promise.withResolvers()
    const resume = Promise.withResolvers()
    w.issues[0].title = "B"
    w.beforePush = async next => {
      prepared.resolve(next.issues[7].owner)
      w.beforePush = async () => {
        // If C enters the swap, let B win it before C reads back the result.
        resume.resolve()
        await first
      }
      await resume.promise
    }
    if (lostReply) w.afterPush = () => { throw new Error("Git timed out after admission") }
    const first = w.poll(2, receipts)
    const admitted = await prepared.promise
    w.issues[0].title = "C"
    const late = await w.poll(365 * 24 * 60, receipts).finally(resume.resolve)
    await first
    delete w.beforePush
    delete w.afterPush
    assert.deepEqual(late.pickups, [])
    assert.equal(w.current.issues[7].owner, admitted)
    w.issues[0].title = "B"
    let winner
    for (const minute of [3, 4, 5, 6]) {
      const retry = await w.poll(minute, receipts)
      assert.deepEqual(retry.errors, [])
      assert.equal(retry.pickups.length, 1)
      winner ??= retry.pickups[0]
      assert.deepEqual(retry.pickups, [winner])
    }
    assert.equal(winner.title, "B")
    assert.equal(winner.seenAt, new Date(at(2)).toISOString())
    assert.notEqual(winner.pickupId, offer.pickupId)
    assert.deepEqual(await w.ack(winner.pickupId), saved)
  }
})

test("a new process recovers a replacement when the writer exited after Git accepted it", async () => {
  const w = await observers()
  const [a] = w.hosts
  await a.poll(0)
  w.change(1)
  const [original] = (await a.run(1, "poll", "--pickup-receipts")).pickups
  w.change(2, "Replacement")
  const runtime = new URL("../../../../../plugins/desk/mcp/src/runtime/", import.meta.url)
  const paths = { config: a.config, state: a.stateFile }
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { pollDrains } from "${runtime}drains.js"
    import { openPickupJournal } from "${runtime}issue-pickup.js"
    const at = ${at.toString()}
    const api = (${snapshotApi.toString()})({ issues: ${JSON.stringify(w.issues)}, comments: [], events: [] })
    await pollDrains({ paths: ${JSON.stringify(paths)}, pickupReceipts: true, now: Date.parse(at(2)),
      connect: async () => api, openPickup: async (...args) => {
        const opened = await openPickupJournal(...args)
        const swap = opened.journal.swap
        opened.journal.swap = async (...changes) => process.exit(await swap(...changes) ? 0 : 1)
        return opened
      } })
    process.exitCode = 2
  `], { env: { ...w.env, GIT_ALLOW_PROTOCOL: "file" }, timeout: 30_000 })
  const head = w.head()
  const [replacement] = (await a.run(3, "poll", "--pickup-receipts")).pickups
  assert.equal(replacement.title, "Replacement")
  assert.equal(replacement.seenAt, new Date(at(2)).toISOString())
  assert.notEqual(replacement.pickupId, original.pickupId)
  assert.deepEqual((await a.run(4, "poll", "--pickup-receipts")).pickups, [replacement])
  assert.equal(w.head(), head)
})

test("a quiet read of the parent after a timed-out push keeps the draft for late confirmation", async () => {
  const w = await localQueue()
  await w.poll(0, receipts)
  w.set(1)
  let delayed
  w.beforePush = next => {
    delayed = structuredClone(next)
    throw new Error("No reply from Git")
  }
  const interrupted = await w.poll(1, receipts)
  assert.deepEqual(interrupted.pickups, [])
  assert.equal(interrupted.errors.length, 1)
  delete w.beforePush
  w.issues = []
  assert.deepEqual((await w.poll(2, receipts)).pickups, [])
  w.current = delayed
  w.set(1)
  const [late] = (await w.poll(3, receipts)).pickups
  assert.equal(late.seenAt, new Date(at(1)).toISOString())
  assert.deepEqual((await w.poll(4, check)).resumed, late)
  assert.deepEqual(await w.ack(late.pickupId), saved)
})

test("a failed checkpoint or a rebind during it leaves the uncertain draft and admitted offer intact", async () => {
  const { w, offer } = await pendingPickup()
  const committed = structuredClone(w.current)
  const drafts = () => JSON.parse(readFileSync(w.paths.state))[repo].pickupAttempts
  w.issues[0].title = "B"
  w.beforePush = () => { throw new Error("No reply") }
  await w.poll(2, receipts)
  const pending = drafts()
  w.issues[0].title = "C"
  for (const minute of [3, 4]) {
    if (minute === 4) w.beforePush = () => w.configure(repo, { ...w.binding, clone: `${w.binding.clone}-other` })
    const result = await w.poll(minute, receipts)
    assert.equal(result.errors.length, 1)
    assert.deepEqual(result.pickups, [])
    assert.deepEqual(drafts(), pending)
    assert.deepEqual(w.current, committed)
  }
  w.configure()
  delete w.beforePush
  w.issues[0].title = offer.title
  assert.deepEqual((await w.poll(5, receipts)).pickups, [offer])
})

for (const prior of [true, false]) for (const lateWins of [true, false]) {
  test(`late Git push ${lateWins ? "wins" : "loses"} against a different proposal ${prior ? "with" : "without"} a prior winner`, async () => {
    const { openPickupJournal } = await import("../../../../../plugins/desk/mcp/src/runtime/issue-pickup.js")
    const w = await observers()
    const [a, b] = w.hosts
    const paths = { config: a.config, state: a.stateFile }
    const poll = (minute, openPickup) => pollDrains({ paths, now: Date.parse(at(minute)), env: w.env,
      pickupReceipts: true, connect: async () => w.api, openPickup })
    await poll(0)
    if (prior) {
      w.change(1, "A")
      assert.equal((await poll(1)).pickups.length, 1)
    }
    // A separate clone lets the old push use its original lease even after this observer has moved its private ref.
    const transport = createWorkJournal({ repo: b.binding.clone, card })
    const parent = await transport.read()
    const initial = w.head()
    w.change(2, "B")
    let delayed
    const timeout = await poll(2, async (...args) => {
      const opened = await openPickupJournal(...args)
      opened.journal.swap = async (_, next) => {
        delayed = structuredClone(next)
        throw new Error("No reply from Git")
      }
      return opened
    })
    assert.deepEqual(timeout.pickups, [])
    assert.equal(timeout.errors.length, 1)
    assert.equal(w.head(), initial)
    w.change(3, "C")
    let landed, checkpoint
    const later = await poll(3, async (...args) => {
      const opened = await openPickupJournal(...args)
      const swap = opened.journal.swap
      opened.journal.swap = async (before, next) => {
        opened.journal.swap = swap
        if (lateWins) landed = await transport.swap(parent, delayed)
        const ok = await swap(before, next)
        checkpoint = w.head()
        if (!lateWins) landed = await transport.swap(parent, delayed)
        return ok
      }
      return opened
    })
    assert.equal(landed, lateWins)
    assert.deepEqual(later.errors, [])
    if (lateWins) {
      assert.deepEqual(later.pickups, [])
      assert.deepEqual(await transport.read(), JSON.parse(JSON.stringify(delayed)))
      w.change(2, "B")
    } else {
      assert.equal(later.pickups[0].title, "C")
      assert.notEqual(checkpoint, initial)
      assert.equal(git("-C", w.remote, "rev-parse", `${checkpoint}^`), initial)
      assert.deepEqual(JSON.parse(git("-C", w.remote, "show", `${checkpoint}:record.json`)), parent)
      assert.equal(git("-C", w.remote, "rev-parse", `${w.head()}^`), checkpoint)
    }
    const head = w.head()
    let winner = later.pickups[0]
    for (const minute of [4, 5, 6, 7]) {
      const retry = await poll(minute)
      assert.deepEqual(retry.errors, [])
      assert.equal(retry.pickups.length, 1)
      winner ??= retry.pickups[0]
      assert.deepEqual(retry.pickups, [winner])
    }
    assert.equal(winner.title, lateWins ? "B" : "C")
    assert.equal(winner.seenAt, new Date(at(lateWins ? 2 : 3)).toISOString())
    assert.deepEqual(await ackWake({ paths, env: w.env, repo, wake: winner.pickupId }), saved)
    assert.deepEqual((await poll(8)).pickups, [])
    assert.equal(w.head(), head)
  })
}

test("a malformed writer record cannot authorize a competing proposal", async () => {
  const { w } = await pendingPickup()
  const original = structuredClone(w.current)
  const states = JSON.parse(readFileSync(w.paths.state))
  states[repo].pickupWriter = { step: "interrupted", pid: 0 }
  writeFileSync(w.paths.state, JSON.stringify(states))
  w.issues[0].title = "Later"
  const result = await w.poll(2, receipts)
  assert.deepEqual(result.pickups, [])
  assert.equal(result.errors[0].code, "drains_pickup_journal_invalid")
  assert.deepEqual(w.current, original)
})

test("losing a sibling swap keeps the targeted recovery hint for the saved winner only", async () => {
  const { w, offer } = await pendingPickup()
  assert.deepEqual(await w.ack(offer.pickupId), saved)
  const before = (await w.poll(2, receipts)).pickupState[repo][0]
  w.issues.push({ ...w.issues[0], number: 8, title: "Sibling" })
  w.beforePush = async () => {
    delete w.beforePush
    const peer = await w.poll(3, { ...receipts, peer: true })
    assert.equal(peer.pickups[0].number, 8)
  }
  const lost = await w.poll(3, receipts)
  assert.deepEqual(lost.errors, [])
  assert.deepEqual(lost.pickups, [])
  const [owned, peer] = lost.pickupState[repo]
  assert.deepEqual(owned, before)
  assert.equal(peer.resume, undefined)
  assert.deepEqual((await w.poll(4, check)).resumed, offer)
  assert.deepEqual((await w.poll(5, receipts)).pickups, [])
})

test("an unknown listing with a deferred sibling cannot publish a speculative edit or poison later polls", async () => {
  const { w, offer } = await pendingPickup()
  const read = () => JSON.parse(readFileSync(w.paths.state))[repo]
  const original = read()
  const journal = structuredClone(w.current)
  const edit = { ...w.issues[0], title: "Revised" }
  w.issues = [edit, { ...edit }, { ...edit, number: 8 }]
  const get = w.api.get
  w.api.get = async route => {
    if (route.endsWith("/8")) throw new Error("Partial sibling read")
    return get(route)
  }
  const failed = await w.poll(2, receipts)
  assert.deepEqual(failed.pickups, [])
  assert.equal(failed.errors.length, 1)
  assert.deepEqual(w.current, journal)
  assert.deepEqual(read().seen, original.seen)
  assert.deepEqual(read().history, original.history)
  assert.deepEqual(read().pending, [])
  w.api.get = get
  w.issues = [edit]
  const healthy = await w.poll(3, receipts)
  assert.deepEqual(healthy.errors, [])
  assert.equal(healthy.pickups[0].title, edit.title)
  assert.notEqual(healthy.pickups[0].pickupId, offer.pickupId)
  assert.deepEqual((await w.poll(4, receipts)).pickups, healthy.pickups)
})

test("following a receipt status hint rechecks just that offer without draining a sibling or named wake", async () => {
  const w = await observers()
  const [a] = w.hosts
  await a.poll(0)
  w.change(1)
  w.issues.push({ ...w.issues[0], number: 8, title: "Sibling" })
  const [offer, sibling] = (await a.run(1, "poll", "--pickup-receipts")).pickups
  assert.equal(sibling.number, 8)
  const config = JSON.parse(readFileSync(a.config))
  const named = { repo: "example/other", session: "named", account: "other" }
  config.drains.push(named)
  writeFileSync(a.config, JSON.stringify(config))
  const states = JSON.parse(readFileSync(a.stateFile))
  states[named.repo] = { seeded: true, seen: {}, pending: [{ number: 42, seenAt: at(1) }] }
  writeFileSync(a.stateFile, JSON.stringify(states))
  const prior = readFileSync(a.stateFile)
  const head = w.head()
  const hint = (await a.run(2, "status")).pickupState[repo][0].resume
  assert.deepEqual(hint, ["poll", "--pickup-receipts", "--resume", check.resume, "--config", a.config, "--state", a.stateFile])
  w.issues[1].title = "A new sibling edit"
  let out = ""
  const io = { stdout: { write: text => { out += text } }, stderr: { write: text => assert.fail(text) } }
  const code = await runDrainsCli({ argv: hint, script, env: w.env, io, now: () => Date.parse(at(2)), connect: async () => w.api })
  assert.equal(code, 0)
  const result = JSON.parse(out)
  assert.deepEqual(result.resumed, offer)
  assert.deepEqual(result.pickups, [])
  assert.deepEqual(result.wakes, [])
  assert.deepEqual(result.pickupState[repo].map(item => item.number), [7])
  assert.deepEqual(readFileSync(a.stateFile), prior)
  assert.equal(w.head(), head)
})

test("a targeted pickup check reads only its issue and never drains or mutates mixed state", async () => {
  const { w, offer } = await pendingPickup()
  assert.deepEqual(await w.ack(offer.pickupId), saved)
  const other = { repo: "example/other", session: "named", account: "other" }
  w.configure("Example/Widgets", w.binding, [other])
  const states = JSON.parse(readFileSync(w.paths.state))
  states[other.repo] = { seeded: true, seen: {}, pending: [{ number: 42 }], targetGone: { session: "named" } }
  writeFileSync(w.paths.state, JSON.stringify(states))
  const prior = readFileSync(w.paths.state)
  const journal = structuredClone(w.current)
  w.issues.push({ ...w.issues[0], number: 8 })
  const asked = []
  const get = w.api.get
  w.api.get = async route => { asked.push(route); return get(route) }
  w.api.openIssues = async () => assert.fail("no listing during targeted check")
  const run = async (resume = check.resume) => {
    const result = await pollDrains({ paths: w.paths, now: Date.parse(at(2)), ...receipts, resume, openPickup: w.openPickup,
      recover: () => assert.fail("no named recovery"), connect: async (account, options) => {
        assert.equal(account, "maintainer")
        assert.equal(options.login, undefined)
        assert.equal(options.verifyLogin, true)
        return w.api
      } })
    assert.deepEqual(result.wakes, [])
    assert.deepEqual(result.pickups, [])
    assert.deepEqual(readFileSync(w.paths.state), prior)
    assert.deepEqual(w.current, journal)
    return result
  }
  assert.deepEqual((await run()).resumed, offer)
  assert.ok(asked.length > 0 && asked.every(route => route === `/repos/${repo}/issues/7`))
  assert.equal((await run("example/other#42")).resumed, undefined)
  assert.equal((await run(`${repo}#8`)).resumed, undefined)
  w.api.login = "other"
  assert.equal((await run()).resumed, undefined)
  w.api.login = "maintainer"
  w.api.get = async () => { throw new Error("offline") }
  assert.equal((await run()).resumed, undefined)
  w.api.get = get
  w.issues[0].title = "Same second edit"
  assert.equal((await run()).resumed, undefined)
})

test("a targeted receipt recheck cancels a stalled read within the time left by the launcher", async t => {
  const { w, offer } = await pendingPickup()
  const before = readFileSync(w.paths.state)
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(at(2)) })
  let journalSignal, request, result
  const run = pollDrains({ paths: w.paths, now: Date.now(), clock: Date.now, ...check,
    env: { ...process.env, DESK_DRAINS_POLL_STARTED_AT: String(Date.now() - 85_000) },
    openPickup: async (...args) => { journalSignal = args[4]; return w.openPickup() },
    connect: async (_, options) => ({ ...w.api, get: async () => {
      request = options.signal
      return new Promise(() => {})
    } }),
  }).then(value => { result = value })
  await new Promise(setImmediate)
  t.mock.timers.tick(5_000)
  await new Promise(setImmediate)
  assert.equal(result?.errors[0]?.code, "drains_poll_timeout")
  await run
  assert.equal(result.resumed, undefined)
  assert.equal(request.aborted, true)
  assert.equal(journalSignal.aborted, true)
  assert.deepEqual(readFileSync(w.paths.state), before)
  assert.deepEqual((await w.poll(3, check)).resumed, offer)
})

test("a newer same-second edit fences the old receipt, even before the old observer polls", async () => {
  const { w, offer } = await pendingPickup()
  w.issues[0].title = "Revised"
  const [newer] = (await w.poll(2, { ...receipts, peer: true })).pickups
  assert.notEqual(newer.pickupId, offer.pickupId)
  assert.deepEqual(await w.ack(offer.pickupId), stale)
  assert.equal((await w.poll(3, check)).resumed, undefined)
  assert.deepEqual((await w.poll(4, { ...check, peer: true })).resumed, newer)
  assert.deepEqual((await w.poll(5, receipts)).pickups, [])
  assert.deepEqual(await w.ack(newer.pickupId), stale)
  w.issues[0].title = "Revised again"
  const [last] = (await w.poll(6, receipts)).pickups
  assert.deepEqual(await w.ack(offer.pickupId), stale)
  assert.deepEqual((await w.poll(7, receipts)).pickups, [last])
})

test("receipt polls lose safely to a concurrent save and a delayed ack cannot settle the next edit", async () => {
  const { w, offer } = await pendingPickup()
  const get = w.api.get
  w.api.get = async route => {
    w.api.get = get
    assert.deepEqual(await w.ack(offer.pickupId), saved)
    return get(route)
  }
  assert.deepEqual((await w.poll(2, receipts)).pickups, [])
  assert.deepEqual(await w.ack(offer.pickupId), repeated)
  let next
  const result = await w.ack(offer.pickupId, { openPickup: async () => {
    const opened = await w.openPickup()
    w.issues[0].title = "Replacement"
    next = (await w.poll(3, receipts)).pickups[0]
    return opened
  } })
  assert.notEqual(result.ok, true)
  assert.deepEqual((await w.poll(4, receipts)).pickups, [next])
})

test("a peer confirming a marked claim during a receipt poll does not block the next change", async () => {
  const { w, offer } = await pendingPickup()
  w.comments = [{ id: 71, user: { login: "maintainer" }, updated_at: at(2), body: `Taking this.\n${offer.claimMarker}` }]
  w.set(2)
  w.beforePush = async () => {
    delete w.beforePush
    assert.equal((await w.poll(2, { ...receipts, peer: true })).pickupState[repo][0].status, "claimed")
  }
  assert.deepEqual((await w.poll(2, receipts)).pickups, [])
  w.issues[0].title = "Revised"
  const next = await w.poll(3, receipts)
  assert.deepEqual(next.errors, [])
  assert.equal(next.pickups[0].title, "Revised")
  assert.notEqual(next.pickups[0].pickupId, offer.pickupId)
})

test("a shared observer gets no new assignment from a peer's finished claim, even after a day", async () => {
  const { w, offer } = await pendingPickup()
  assert.equal((await w.ack(offer.pickupId)).reason, "saved")
  const peer = { ...receipts, peer: true }
  w.comments = [{ id: 61, user: { login: "maintainer" }, updated_at: at(2),
    body: `Ready for review: coordinator verified transfer ${"a".repeat(64)}\n${offer.claimMarker}` }]
  w.set(2)
  assert.equal((await w.poll(2, peer)).pickupState[repo][0].status, "claimed")
  w.issues.push({ number: 8, title: "New", state: "open", created_at: at(1500), updated_at: at(1500) })
  const next = await w.poll(1500, peer)
  assert.deepEqual(next.pickups.map(pickup => pickup.number), [8])
  assert.doesNotMatch(next.pickups[0].message, /issuecomment-61/u)
  assert.deepEqual((await w.poll(1500, receipts)).pickups, [])
  w.issues[0].title = "New information"
  w.issues[0].updated_at = at(1501)
  const changed = (await w.poll(1501, peer)).pickups.find(pickup => pickup.number === 7)
  assert.match(changed.message, /https:\/\/github.com\/example\/widgets\/issues\/7#issuecomment-61/u)
  assert.match(changed.message, /existing owner.*do not start another writer/iu)
  assert.deepEqual((await w.poll(1502, peer)).pickups.find(pickup => pickup.number === 7), changed)
  assert.deepEqual((await w.poll(1502, receipts)).pickups, [])
  w.issues[0].title = "More information before confirmation"
  w.issues[0].updated_at = at(1503)
  const [replacement] = (await w.poll(1503, receipts)).pickups
  assert.notEqual(replacement.pickupId, changed.pickupId)
  assert.match(replacement.message, /existing owner.*issuecomment-61.*do not start another writer/iu)
  assert.deepEqual((await w.poll(1504, receipts)).pickups, [replacement])
  assert.equal((await w.poll(1504, { ...peer, resume: check.resume })).resumed, undefined)
  w.comments.push({ id: 62, user: { login: "maintainer" }, updated_at: at(1505), body: `Answered.\n${replacement.answerMarker}` })
  w.issues[0].updated_at = at(1505)
  w.issues[0].title = "Another question after the answer"
  const answered = (await w.poll(1505, peer)).pickups.find(pickup => pickup.number === 7)
  assert.doesNotMatch(answered.message, /issuecomment-61/u)
})

test("receipt checks hold on a changed binding, unreadable journal, torn state or concurrent verification", async () => {
  const { w, offer } = await pendingPickup()
  const original = readFileSync(w.paths.state)
  w.configure(repo, { ...w.binding, clone: `${w.binding.clone}-other` })
  assert.deepEqual(await w.ack(offer.pickupId), held)
  assert.equal((await w.poll(2, check)).resumed, undefined)
  assert.deepEqual((await w.poll(3, receipts)).pickups, [])
  w.configure()
  const fail = async () => { throw new Error("cannot verify") }
  assert.deepEqual(await w.ack(offer.pickupId, { openPickup: fail }), held)
  assert.equal((await w.poll(4, { ...check, open: fail })).resumed, undefined)
  const changed = JSON.parse(original)
  changed[repo].pickupAttempts[7].event.title = "Damaged"
  writeFileSync(w.paths.state, JSON.stringify(changed))
  assert.deepEqual(await w.ack(offer.pickupId), held)
  assert.equal((await w.poll(5, check)).resumed, undefined)
  writeFileSync(w.paths.state, "{")
  assert.deepEqual(await w.ack(offer.pickupId), held)
  assert.equal(readFileSync(w.paths.state, "utf8"), "{")
  writeFileSync(w.paths.state, original)
  let reads = 0
  const open = async () => ++reads === 2 ? fail() : w.openPickup()
  assert.deepEqual((await w.poll(6, { ...receipts, open })).pickups, [])
  reads = 0
  assert.equal((await w.poll(7, { ...check, open })).resumed, undefined)
  assert.deepEqual((await w.poll(8, receipts)).pickups, [offer])
})

test("receipt checks cannot use a cached or fallback login when GitHub cannot verify the account", async () => {
  await assert.rejects(connectGithub("maintainer", { login: "maintainer", verifyLogin: true,
    spawn: () => ({ status: 0, stdout: "synthetic" }),
    fetchImpl: async () => new Response("", { status: 403 }),
  }), { code: "drains_github_refused" })
  const fresh = await connectGithub("maintainer", { login: "maintainer", verifyLogin: true,
    spawn: () => ({ status: 0, stdout: "synthetic" }),
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.github.com/user")
      assert.equal(init.headers["Cache-Control"], "no-cache")
      return Response.json({ login: "different-account" })
    },
  })
  assert.equal(fresh.login, "different-account")
})

test("a receipt survives quiet bot activity; an unreadable interval or a closed issue cannot release it", async () => {
  const { w, offer } = await pendingPickup()
  w.comments = [{ id: 19, user: { login: "bot[bot]", type: "Bot" }, body: "<!-- ouro-drain-status -->", updated_at: at(2) }]
  w.set(2)
  assert.deepEqual((await w.poll(2, receipts)).pickups, [offer])
  assert.deepEqual((await w.poll(3, check)).resumed, offer)
  w.page = { hasMore: true }
  assert.equal((await w.poll(4, check)).resumed, undefined)
  assert.deepEqual((await w.poll(4, receipts)).pickups, [])
  delete w.page
  w.issues = []
  assert.deepEqual((await w.poll(5, receipts)).pickups, [])
  assert.equal((await w.poll(5, check)).resumed, undefined)
  assert.deepEqual(await w.ack(offer.pickupId), stale)
})

test("targeted receipt checks hold on budget limits, account errors and movement during a read", async () => {
  const { w, offer } = await pendingPickup()
  const old = readFileSync(w.paths.state)
  const paused = JSON.parse(old)
  paused[repo].quota = { limit: 5000, remaining: 0, reset: Date.parse(at(60)) / 1000, at: at(2) }
  writeFileSync(w.paths.state, JSON.stringify(paused))
  const refused = await w.poll(3, check)
  assert.equal(refused.resumed, undefined)
  assert.equal(refused.errors[0].code, "drains_rate_limited")
  delete paused[repo].quota
  paused[repo].hold = "Account paused"
  writeFileSync(w.paths.state, JSON.stringify(paused))
  assert.equal((await w.poll(3, check)).resumed, undefined)
  writeFileSync(w.paths.state, old)
  const get = w.api.get
  w.api.get = async route => {
    w.api.get = get
    await w.ack(offer.pickupId)
    return get(route)
  }
  assert.equal((await w.poll(4, check)).resumed, undefined)
  assert.deepEqual(await w.ack(offer.pickupId), repeated)
  w.api.get = async route => {
    w.api.get = get
    w.configure(repo, { ...w.binding, clone: `${w.binding.clone}-replaced` })
    return get(route)
  }
  assert.equal((await w.poll(5, check)).resumed, undefined)
  w.configure()
  w.api.quota = () => ({ limit: 5000, remaining: 0, reset: Date.parse(at(60)) / 1000, at: at(2) })
  assert.equal((await w.poll(6, check)).resumed, undefined)
  delete w.api.quota
  w.comments = [{ id: 42, user: { login: "maintainer" }, updated_at: at(7), body: `Done.\n${offer.answerMarker}` }]
  w.set(7)
  const read = await w.poll(7, receipts)
  assert.equal(read.pickupState[repo][0].status, "answered")
  assert.equal((await w.poll(8, check)).resumed, undefined)
})

test("two reporters of the same save agree and a named wake cannot roll back their receipt", async () => {
  const { w, offer } = await pendingPickup()
  const named = { repo: "example/other", session: "named" }
  const events = [{ number: 8 }]
  const states = JSON.parse(readFileSync(w.paths.state))
  states[named.repo] = { pending: events }
  w.configure(repo, w.binding, [named])
  writeFileSync(w.paths.state, JSON.stringify(states))
  const both = await Promise.all([w.ack(offer.pickupId), w.ack(offer.pickupId)])
  assert.deepEqual(both, [saved, repeated])
  const latest = readFileSync(w.paths.state)
  writeFileSync(w.paths.state, JSON.stringify(states))
  let overlap = true
  const paths = { state: w.paths.state, get config() {
    if (overlap) writeFileSync(w.paths.state, latest)
    overlap = false
    return w.paths.config
  } }
  const namedAck = ackWake({ paths, ...named, wake: wakeId(named.repo, events), now: Date.parse(at(2)) })
  assert.equal(namedAck.changed, true)
  assert.deepEqual(JSON.parse(readFileSync(w.paths.state))[named.repo].pending, [])
  assert.deepEqual(await w.ack(offer.pickupId), repeated)
})

test("an in-flight receipt poll cannot restore a removed local owner", async () => {
  const { w } = await pendingPickup()
  w.issues[0].title = "Edit made before removal"
  const get = w.api.get
  w.api.get = async route => {
    writeFileSync(w.paths.state, "{}")
    return get(route)
  }
  const lost = await w.poll(2, receipts)
  assert.deepEqual(lost.pickups, [])
  assert.deepEqual(JSON.parse(readFileSync(w.paths.state)), {})
})

test("a malformed observer file stays untouched before and during a receipt poll", async () => {
  const { w } = await pendingPickup()
  const get = w.api.get
  w.api.get = async route => {
    w.api.get = get
    writeFileSync(w.paths.state, "{")
    return get(route)
  }
  assert.deepEqual((await w.poll(2, receipts)).pickups, [])
  assert.equal(readFileSync(w.paths.state, "utf8"), "{")
  await assert.rejects(w.poll(3, receipts), /restore.*state/iu)
  assert.equal(readFileSync(w.paths.state, "utf8"), "{")
})

test("no save credit for a duplicated, misbound or inconsistent attempt", async () => {
  const { w, offer } = await pendingPickup()
  const before = readFileSync(w.paths.state)
  for (const damage of [
    state => { state.pickupAttempts[8] = state.pickupAttempts[7] },
    state => { state.pickupAttempts[7].event.number = 8 },
    state => { state.pickupState[0].status = "claimed" },
    state => { state.seen[7].change = "0".repeat(64) },
  ]) {
    const states = JSON.parse(before)
    damage(states[repo])
    writeFileSync(w.paths.state, JSON.stringify(states))
    assert.deepEqual(await w.ack(offer.pickupId), held)
    assert.equal((await w.poll(2, check)).resumed, undefined)
  }
  writeFileSync(w.paths.state, before)
  w.current.seen[7].change = "0".repeat(64)
  assert.deepEqual(await w.ack(offer.pickupId), held)
  assert.equal((await w.poll(3, check)).resumed, undefined)
  assert.deepEqual(readFileSync(w.paths.state), before)
})

test("the stable launcher rechecks and receipts the exact pickup after pruning the offering release", async () => {
  const w = await observers()
  const [a, b] = w.hosts
  await a.poll(0)
  const home = drainsHome({ env: w.env })
  const stable = path.join(home, "run.mjs")
  const remote = path.join(w.env.XDG_STATE_HOME, "desk-release")
  const mcp = path.join(remote, "plugins", "desk", "mcp")
  mkdirSync(path.join(mcp, "scripts"), { recursive: true })
  git("-C", remote, "init", "-q", "-b", "release")
  for (const item of ["src", "package.json", "scripts/drains-launcher.mjs"]) {
    cpSync(path.resolve(path.dirname(script), "..", item), path.join(mcp, item), { recursive: true })
  }
  w.change(1)
  writeFileSync(path.join(mcp, "scripts", "drains.js"), `
    import { runDrainsCli } from "../src/runtime/drains-cli.js"
    const at = ${at.toString()}
    const api = (${snapshotApi.toString()})({ issues: ${JSON.stringify(w.issues)}, comments: [], events: [] })
    process.exitCode = await runDrainsCli({ argv: process.argv.slice(2), script: process.argv[1], now: () => Date.parse(at(1)), connect: async () => api })
  `)
  const publish = version => {
    writeFileSync(path.join(mcp, "..", "plugin.json"), JSON.stringify({ version }))
    git("-C", remote, "add", "plugins")
    git("-C", remote, "-c", "user.name=Example", "-c", "user.email=test@example.invalid", "commit", "-qm", version)
  }
  const env = { ...w.env, DESK_DRAINS_RELEASE_URL: remote, GIT_ALLOW_PROTOCOL: "file" }
  const run = ([node, ...args]) => JSON.parse(execFileSync(node, args, { env, encoding: "utf8", timeout: 30_000 }))
  const poll = (...args) => run([process.execPath, stable, "poll", "--pickup-receipts", "--config", a.config, "--state", a.stateFile, ...args])
  publish("1")
  const first = poll()
  const [offer] = first.pickups
  assert.deepEqual(offer.ack, [process.execPath, stable, "ack", "--repo", repo, "--wake", offer.pickupId, "--config", a.config, "--state", a.stateFile])
  assert.deepEqual(run(offer.ack.slice(0, -2)), held)
  assert.deepEqual(run([...offer.ack, "--error", "session archived"]), held)
  assert.deepEqual((await b.run(2, "poll", "--pickup-receipts")).pickups, [])
  assert.deepEqual(await b.run(2, ...offer.ack.slice(2, 7)), stale)
  const status = () => run([process.execPath, stable, "status", "--config", a.config, "--state", a.stateFile]).pickupState[repo][0]
  assert.equal(status().runnerSave, "pending")
  publish("2")
  utimesSync(path.join(home, "last-fetch"), 1, 1)
  const retry = poll()
  assert.equal(retry.desk.version, "2")
  assert.ok(!existsSync(first.desk.script))
  assert.deepEqual(retry.pickups, [offer])
  assert.deepEqual(run(offer.ack), saved)
  assert.deepEqual(run(offer.ack), repeated)
  assert.deepEqual(poll("--resume", check.resume).resumed, offer)
  assert.deepEqual(poll().pickups, [])
  const waiting = status()
  assert.equal(waiting.runnerSave, "saved")
  assert.equal(waiting.status, "unconfirmed")
  assert.deepEqual(waiting.resume, ["poll", "--pickup-receipts", "--resume", check.resume, "--config", a.config, "--state", a.stateFile])
  assert.doesNotMatch(JSON.stringify(waiting), /ouro-pickup/u)
  assert.equal(JSON.stringify(waiting).includes(offer.pickupId), false)
  w.comments = [{ id: 17, user: { login: "maintainer" }, updated_at: at(3), body: `Taking this.\n${offer.claimMarker}` }]
  w.change(3)
  assert.equal((await a.run(3, "poll", "--pickup-receipts", "--resume", check.resume)).resumed, undefined)
  const confirmed = await a.run(3, "poll", "--pickup-receipts")
  assert.equal(confirmed.pickupState[repo][0].commentId, 17)
  assert.equal(confirmed.pickupState[repo][0].status, "claimed")
  assert.deepEqual(run(offer.ack), stale)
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

async function unreadAtBoundary(setup = () => {}, observed = at(1)) {
  const w = await localQueue()
  w.issues = [1, 2].map(number => ({ number, title: "Existing", created_at: at(-1), updated_at: at(1) }))
  w.window = { from: observed, through: observed }
  setup(w)
  meterWindow(w, 37, 60)
  await w.poll(1)
  assert.deepEqual(Object.keys(w.current.seedRemaining), ["2"])
  meterWindow(w, 5000, 121)
  return w
}

test("an unresolved body edit in the listing second survives an unrelated bot refresh and observer change", async () => {
  const w = await unreadAtBoundary()
  w.issues[1].body = "Reader's change"
  w.editsByIssue = { 2: [bodyEdit("H", 1)] }
  const first = await w.poll(61, { peer: true })
  assert.equal(first.errors.length, 1)
  assert.deepEqual(first.pickups, [])
  w.issues[1].body = "Later automated report"
  w.issues[1].updated_at = at(63)
  w.editsByIssue[2].push(bodyEdit("B", 63, true))
  const later = await w.poll(64)
  assert.equal(later.errors[0]?.code, "drains_seed_history_unknown")
  assert.equal(w.current.seeded, false)
  assert.deepEqual(later.pickups, [])
  assert.doesNotMatch(JSON.stringify(w.current), /Reader's change|Later automated report/u)
})

test("a same-count reader edit in the listing second cannot be adopted as old without its preimage", async () => {
  const w = await unreadAtBoundary(w => {
    w.commentsByIssue = { 2: [{ id: 21, user: { login: "reader" }, body: "Original", created_at: at(0), updated_at: at(0) }] }
  })
  Object.assign(w.commentsByIssue[2][0], { updated_at: at(1), body: "Correction" })
  const result = await w.poll(61, { peer: true })
  assert.equal(result.errors[0]?.code, "drains_seed_history_unknown")
  assert.equal(w.current.seeded, false)
  assert.deepEqual(result.pickups, [])
  w.issues[1].updated_at = at(62)
  w.commentsByIssue[2][0].updated_at = at(62)
  assert.equal((await w.poll(62)).errors[0]?.code, "drains_seed_history_unknown")
})

// Simulate the trusted operator accounting for this issue only through the frozen revision.
async function reconcileHeld(journal, before, number) {
  const after = structuredClone(before)
  after.seen[number] = after.seedRemaining[number].held
  delete after.seedRemaining[number]
  assert.equal(await journal.swap(before, after), true)
  assert.deepEqual(await journal.read(), after)
}

test("a trusted journal reconciliation covers only the held revision, not the next reader change", async () => {
  const w = await observers()
  const [a, b] = w.hosts
  w.change(1)
  w.window = { from: at(1), through: at(1) }
  w.firstListing = structuredClone(w.issues)
  w.issues[0].body = "Correction at the boundary"
  w.edits = [bodyEdit("H", 1)]
  assert.equal((await a.poll(1)).errors[0]?.code, "drains_seed_history_unknown")
  const before = await w.journal.read()
  const held = before.seedRemaining[7].held
  assert.equal(held?.snapshot.issueId, 707)
  assert.doesNotMatch(JSON.stringify(before), /Correction|Fix the handle|Broken/u)
  w.change(2)
  w.issues[0].body = "Correction at the boundary"
  w.comments = [{ id: 42, user: { login: "reader" }, body: "Another detail", updated_at: at(2) }]
  assert.deepEqual((await b.poll(2)).pickups, [])
  assert.deepEqual(await w.journal.read(), before)
  await reconcileHeld(w.journal, before, 7)
  const resumed = await b.poll(3)
  assert.deepEqual(resumed.errors, [])
  assert.deepEqual(resumed.pickups.map(item => item.why), ["comment 42 by reader"])
  assert.deepEqual((await a.poll(4)).pickups, [])
})

test("a complete history of only bot edits stays quiet even within the listing second", async () => {
  const w = await unreadAtBoundary()
  w.issues[1].body = "Bot report"
  w.editsByIssue = { 2: [bodyEdit("B", 1, true)] }
  const next = await w.poll(61)
  assert.deepEqual(next.errors, [])
  assert.deepEqual(next.pickups, [])
  assert.equal(w.current.seeded, true)
})

test("priority and assignment newly present in the listing second use the original field state", async () => {
  for (const [field, value, event, reason] of [
    ["labels", { name: "priority" }, "labeled", "labeled priority"],
    ["assignees", { login: "reader" }, "assigned", "assigned reader"],
  ]) {
    const w = await unreadAtBoundary()
    w.issues[1][field] = [value]
    w.api.issueEvents = async (_, number) => number === 2 ? [{ id: 25, event, created_at: at(1), label: value, assignee: value }] : []
    const result = await w.poll(61, { peer: true })
    assert.deepEqual(result.pickups.map(item => item.why), [reason])
    assert.deepEqual((await w.poll(62)).pickups, [])
    assert.doesNotMatch(JSON.stringify(w.current), /priority|reader/u)
  }
})

test("old activity at an issue's update time stays quiet, as does a later bot-only body refresh", async () => {
  const w = await unreadAtBoundary(w => {
    w.issues[1].labels = ["priority"]
    w.commentsByIssue = { 2: [{ id: 11, user: { login: "reader" }, body: "Already edited", created_at: at(0), updated_at: at(1) }] }
  }, at(10))
  w.api.issueEvents = async (_, number) => number === 2 ? [{ id: 12, event: "labeled", label: { name: "priority" }, created_at: at(1) }] : []
  const get = w.api.get
  w.api.get = async route => {
    const result = await get(route)
    if (result.body.number === 2) result.body.labels = [{ name: "priority" }]
    return result
  }
  w.issues[1].updated_at = at(12)
  w.issues[1].body = "Bot refresh"
  w.editsByIssue = { 2: [bodyEdit("H", 1), bodyEdit("B", 12, true)] }
  const complete = await w.poll(61)
  assert.deepEqual(complete.errors, [])
  assert.deepEqual(complete.pickups, [])
  assert.equal(w.current.seeded, true)
})

test("a second membership pass finds C after A closes between pages, and later omissions are not new issues", async () => {
  const w = await localQueue()
  const row = number => ({ number, title: "Old", created_at: at(-1), updated_at: at(0) })
  w.window = { from: at(5), through: at(5) }
  w.firstListing = [1, 2, 4].map(row)
  w.issues = [2, 3, 4].map(row)
  const initial = await w.poll(5)
  assert.deepEqual(initial.errors, [])
  assert.deepEqual(initial.pickups, [])
  assert.ok(w.current.seen[1]?.goneAt)
  assert.ok(w.current.seen[3]?.snapshot)
  w.issues.push(row(5))
  const later = await w.poll(6)
  assert.deepEqual(later.pickups, [])
  assert.ok(w.current.seen[5]?.snapshot)
})

test("an old issue missed on the first pass with intervening activity keeps its verified evidence for reconciliation", async () => {
  const w = await localQueue()
  w.window = { from: at(1), through: at(1) }
  w.firstListing = []
  w.set(2)
  const held = await w.poll(2)
  assert.equal(held.errors[0]?.code, "drains_seed_history_unknown")
  assert.deepEqual(held.pickups, [])
  assert.equal(w.current.seeded, false)
  const revision = w.current.seedRemaining[7].held
  assert.equal(revision?.snapshot.issueId, 707)
  w.set(3)
  assert.equal((await w.poll(3, { peer: true })).errors[0]?.code, "drains_seed_history_unknown")
  assert.deepEqual(w.current.seedRemaining[7].held, revision)
})

test("a previously closed issue absent from both passes can return on a verified post-inventory reopen", async () => {
  const w = await localQueue()
  w.window = { from: at(1), through: at(1) }
  await w.poll(1)
  w.set(2)
  w.events = [{ id: 12, event: "reopened", created_at: at(2) }]
  const next = await w.poll(2)
  assert.deepEqual(next.pickups.map(item => item.why), ["reopened"])
  assert.deepEqual((await w.poll(3, { peer: true })).pickups, [])
})

test("a verified reopen during a quota pause and a new issue each have one recoverable winner", async () => {
  const w = await observers()
  const [a, b] = w.hosts
  w.window = { from: at(1), through: at(1) }
  w.issues = [1, 2].map(number => ({ number, title: "Existing", updated_at: at(0) }))
  meterWindow(w, 37, 60)
  assert.equal((await a.poll(1)).errors[0]?.code, "drains_rate_limited")
  w.issues.push({ number: 7, title: "Returned", created_at: at(-5), updated_at: at(2) },
    { number: 8, title: "New", created_at: at(3), updated_at: at(3) })
  w.events = [{ id: 11, event: "closed", created_at: at(0) }, { id: 12, event: "reopened", created_at: at(2) }]
  meterWindow(w, 5000, 121)
  const resumed = await b.poll(61)
  assert.deepEqual(resumed.errors, [])
  assert.deepEqual(resumed.pickups.map(item => [item.number, item.why]), [[7, "reopened"], [8, "new issue"]])
  const peer = await a.run(62, "poll", "--resume", `${repo}#7`)
  assert.deepEqual(peer.pickups, [])
  assert.equal(peer.resumed, undefined)
  const owner = await b.run(63, "poll", "--resume", `${repo}#7`)
  assert.deepEqual(owner.pickups, [])
  assert.equal(owner.resumed.claimMarker, resumed.pickups[0].claimMarker)
})

test("old and tied reopen events are not proof that an omitted issue returned after the first listing", async () => {
  for (const minute of [0, 1]) {
    const w = await localQueue()
    w.window = { from: at(1), through: at(1) }
    w.firstListing = []
    w.set(2)
    w.events = [{ id: 12, event: "reopened", created_at: at(minute) }]
    const result = await w.poll(2)
    assert.deepEqual(result.pickups, [])
    assert.equal(result.errors[0]?.code, "drains_seed_history_unknown")
    assert.equal(w.current.seedRemaining[7].held.snapshot.issueId, 707)
  }
})

test("a missing or backward server observation cannot seed work", async () => {
  for (const window of [{ from: "missing", through: at(2) }, { from: at(2), through: at(1) }]) {
    const w = await localQueue()
    w.window = window
    w.set(0)
    const result = await w.poll(2)
    assert.equal(result.errors.length, 1)
    assert.equal(w.current.seeded, false)
    assert.deepEqual(result.pickups, [])
  }
})

test("an edit inside a multi-page observation interval is not proven later by the issue clock", async () => {
  const w = await localQueue()
  w.issues = [1, 2].map(number => ({ number, title: "Existing", updated_at: at(1) }))
  w.window = { from: at(1), through: at(3) }
  w.commentsByIssue = { 2: [{ id: 21, user: { login: "reader" }, body: "Original", created_at: at(0), updated_at: at(0) }] }
  meterWindow(w, 37, 60)
  await w.poll(3)
  w.issues[1].updated_at = at(2)
  Object.assign(w.commentsByIssue[2][0], { updated_at: at(2), body: "During the listing" })
  meterWindow(w, 5000, 121)
  const result = await w.poll(61)
  assert.equal(result.errors[0]?.code, "drains_seed_history_unknown")
  assert.deepEqual(result.pickups, [])
  assert.equal(w.current.seeded, false)
})

test("a changed pickup after two slow unchanged reads gets time for its second snapshot", async t => {
  const w = await localQueue()
  w.issues = [1, 2, 3].map(number => ({ number, title: "Existing", updated_at: at(0) }))
  await w.poll(0, receipts)
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(at(3)) })
  const read = w.api.editPage
  w.api.editPage = async (...args) => {
    t.mock.timers.tick(11_000)
    return read(...args)
  }
  const run = () => pollDrains({ ...receipts, paths: w.paths, connect: async () => w.api,
    openPickup: w.openPickup, now: Date.now(), clock: Date.now })
  Object.assign(w.issues[2], { updated_at: at(2), title: "Changed" })
  assert.deepEqual((await run()).pickups, [])
  assert.deepEqual((await run()).pickups.map(item => item.number), [3])
})

test("a deferred pickup already first in the list is checked after a slow listing", async () => {
  const w = await localQueue()
  await w.poll(0)
  w.set(1)
  const list = w.api.openIssues
  let elapsed = 0
  w.api.openIssues = async () => { elapsed += 36_000; return list() }
  const paused = await pollDrains({ paths: w.paths, connect: async () => w.api,
    openPickup: w.openPickup, now: Date.parse(at(1)), clock: () => elapsed })
  assert.equal(paused.errors[0]?.code, "drains_issues_deferred")
  assert.deepEqual(paused.pickups, [])
  assert.deepEqual(w.current.seen, {})
  w.api.openIssues = list
  assert.deepEqual((await w.poll(2)).pickups.map(item => [item.number, item.why]), [[7, "new issue"]])
  assert.deepEqual((await w.poll(3)).pickups, [])
})

test("slow shared setup saves verified members for the next observer and rechecks changes before offering them", async t => {
  const w = await localQueue()
  w.issues = [1, 2, 3].map(number => ({ number, title: "Existing", updated_at: at(0) }))
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(at(3)) })
  const read = w.api.editPage
  w.api.editPage = async (...args) => {
    t.mock.timers.tick(11_000)
    return read(...args)
  }
  const run = peer => pollDrains({ ...receipts, paths: peer ? { ...w.paths, state: `${w.paths.state}.peer` } : w.paths,
    connect: async () => w.api, openPickup: w.openPickup, now: Date.now(), clock: Date.now })
  const first = await run()
  assert.deepEqual(first.pickups, [])
  assert.deepEqual(Object.keys(w.current.seen), ["1"])
  assert.deepEqual(Object.keys(w.current.seedRemaining), ["2", "3"])
  assert.equal(w.current.seeded, false)
  Object.assign(w.issues[1], { updated_at: at(1), title: "First change" })
  assert.deepEqual((await run(true)).pickups, [])
  assert.deepEqual(Object.keys(w.current.seedRemaining), ["3"])
  Object.assign(w.issues[1], { updated_at: at(2), title: "Latest change" })
  assert.deepEqual((await run()).pickups, [])
  assert.equal(w.current.seeded, true)
  assert.equal(w.current.seen[2].updatedAt, at(1))
  const next = await run(true)
  assert.deepEqual(next.pickups.map(item => [item.number, item.title]), [[2, "Latest change"]])
  Object.assign(w.issues[2], { updated_at: at(3), title: "Changed at the end of the list" })
  const tail = await run(true)
  assert.deepEqual(tail.pickups.map(item => item.number), [3], "resume at the deferred issue without replaying an unchecked receipt")
})

test("a rebind during the first listing prevents a write to the old journal", async () => {
  const w = await localQueue()
  w.set(0)
  const list = w.api.seedListing
  w.api.seedListing = async (...args) => {
    const page = await list(...args)
    w.configure(repo, { ...w.binding, clone: `${w.binding.clone}-other` })
    return page
  }
  const held = await w.poll(0)
  assert.equal(held.errors[0]?.code, "drains_pickup_journal_invalid")
  assert.deepEqual(held.pickups, [])
  assert.deepEqual(w.current, seed())
})

test("a failed first checkpoint preserves a journal history warning and leaves the inventory untouched", async () => {
  const w = await localQueue()
  w.set(0)
  w.beforePush = () => { throw Object.assign(new Error("Journal rolled back"), { code: "work_journal_history_mismatch" }) }
  const held = await w.poll(0)
  assert.equal(held.errors[0]?.code, "work_journal_history_mismatch")
  assert.deepEqual(held.pickups, [])
  assert.deepEqual(w.current, seed())
})

test("a lost first checkpoint reply hides transport details and the next observer detects a later edit", async () => {
  const w = await localQueue()
  w.set(0)
  w.afterPush = () => { throw new Error("Git transport details") }
  const held = await w.poll(0)
  assert.equal(held.errors[0]?.code, "drains_pickup_journal_invalid")
  assert.doesNotMatch(JSON.stringify(held), /Git transport details/u)
  assert.deepEqual(held.pickups, [])
  assert.equal(w.current.seedRemaining[7].updatedAt, at(0))
  delete w.afterPush
  w.set(1)
  w.issues[0].title = "Changed after the checkpoint"
  const retry = await w.poll(1, { peer: true })
  assert.deepEqual(retry.pickups.map(item => [item.number, item.why]), [[7, "title or body edited"]])
})

for (const failure of ["failed", "timed-out"]) test(`a ${failure} membership recheck keeps the first observation through restart`, async t => {
  const w = await localQueue()
  w.set(0)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const read = w.api.seedListing
  w.api.seedListing = async (repo, start) => {
    if (start && failure === "timed-out") return new Promise(() => {})
    if (start) throw new Error("Page two failed")
    return read(repo)
  }
  const run = w.poll(0)
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  const first = await run
  assert.equal(first.errors.length, 1)
  assert.equal(w.current.seeded, false)
  assert.equal(w.current.seedRemaining?.[7].updatedAt, at(0))
  w.api.seedListing = read
  w.set(1)
  w.issues[0].title = "Changed while waiting"
  const next = await w.poll(1, { peer: true })
  assert.deepEqual(next.pickups.map(item => item.why), ["title or body edited"])
})

test("a field change cannot become baseline before its event or while the final issue disagrees", async () => {
  const w = await unreadAtBoundary()
  w.issues[1].labels = [{ name: "priority" }]
  assert.equal((await w.poll(61)).errors.length, 1)
  w.api.issueEvents = async (_, number) => number === 2 ? [{ id: 22, event: "labeled", created_at: at(1) }] : []
  assert.equal((await w.poll(61)).errors[0]?.code, "drains_seed_history_unknown")
  assert.equal(w.current.seedRemaining[2].held, undefined)
  w.api.issueEvents = async (_, number) => number === 2 ? [{ id: 22, event: "labeled", label: { name: "priority" }, created_at: at(1) }] : []
  const get = w.api.get
  w.api.get = async route => {
    const result = await get(route)
    if (result.body.number === 2) result.body.labels = []
    return result
  }
  assert.equal((await w.poll(62)).errors.length, 1)
  w.api.get = get
  assert.equal((await w.poll(63)).pickups[0]?.why, "labeled priority")
})

async function firstListing(numbers) {
  const w = await localQueue()
  w.window = { from: at(1), through: at(1) }
  w.firstListing = numbers.map(number => ({ number, title: "Existing", created_at: at(-1), updated_at: at(1) }))
  w.issues = structuredClone(w.firstListing)
  return w
}

test("setup admits a provably new tied reply and a later reader edit but not routine reports", async () => {
  const w = await firstListing([1, 2, 3])
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", pickupJournal: w.binding,
    ignoreComments: [{ author: "robot", match: "^Routine" }] }] }))
  const comment = (id, login, body, created, updated) => ({ id, user: { login }, body, created_at: at(created), updated_at: at(updated) })
  w.firstListing[0].comments = 1
  w.issues[1].updated_at = at(2)
  w.commentsByIssue = {
    1: [comment(10, "reader", "Original", 0, 0), comment(11, "reader", "New", 1, 1)],
    2: [comment(20, "reader", "Revised", 0, 2)],
    3: [comment(30, "maintainer", "<!-- ouro-drain-status -->", 0, 1),
      comment(31, "checks[bot]", "<!-- ouro-drain-status -->", 0, 1), comment(32, "robot", "Routine report", 0, 1)],
  }
  const result = await w.poll(2)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.pickups.map(item => item.why), ["comment 11 by reader", "comment 20 by reader"])
  assert.deepEqual((await w.poll(3, { peer: true })).pickups, [])
})

const linkedIssue = (number, minute, body = "") => ({
  id: 100 + number, event: "cross-referenced", created_at: at(minute), source: { issue: { id: 200 + number, number, body } },
})

test("shared pickup finishes inventory after a later mention and offers the next mention once without an issue update", async () => {
  const w = await observers()
  const [a, b] = w.hosts
  w.change(1)
  w.window = { from: at(3), through: at(3) }
  const timeline = [linkedIssue(9, 2)]
  w.api.timeline = async () => timeline
  const first = await a.poll(3)
  assert.deepEqual(first.errors, [])
  assert.deepEqual(first.pickups, [])
  const baseline = await w.journal.read()
  assert.equal(baseline.seeded, true)

  timeline.push(linkedIssue(10, 4))
  const next = await b.poll(4)
  assert.deepEqual(next.errors, [])
  assert.deepEqual(next.pickups.map(item => item.why), ["cross-reference from example/widgets#10"])
  assert.notEqual((await w.journal.read()).seen[7].snapshot.proof, baseline.seen[7].snapshot.proof)
  const repeat = await a.poll(5)
  assert.deepEqual(repeat.errors, [])
  assert.deepEqual(repeat.pickups, [])
})

test("setup holds a body without edit history, a reopen, a transient label and a reference tied to the listing", async () => {
  const w = await firstListing([1, 2, 3, 4])
  w.issues[0].body = "Changed without edit history"
  w.api.issueEvents = async (_, number) => {
    if (number === 2) return [{ id: 21, event: "reopened", created_at: at(1) }]
    if (number === 3) return ["labeled", "unlabeled"].map((event, i) => ({ id: 31 + i, event, label: { name: "priority" }, created_at: at(1) }))
    return []
  }
  w.api.timeline = async (_, number) => number === 4 ? [linkedIssue(9, 1)] : []
  const result = await w.poll(2)
  assert.equal(result.errors[0]?.code, "drains_seed_history_unknown")
  assert.deepEqual(result.pickups, [])
  assert.deepEqual(Object.values(w.current.seedRemaining).map(row => row.held?.snapshot.issueId), [701, 702, 703, 704])
})

test("setup offers later reopen, label and reference events but ignores the drain's own work", async () => {
  const w = await firstListing([1, 2, 3, 4, 5])
  for (const issue of w.issues) issue.updated_at = at(2)
  w.issues[1].labels = [{ name: "priority" }]
  w.issues.push({ number: 6, title: "Filed by the drain", body: "<!-- ouro-drain-status -->", created_at: at(2), updated_at: at(2) })
  w.api.issueEvents = async (_, number) => {
    if (number === 1) return ["closed", "reopened"].map((event, i) => ({ id: 11 + i, event, created_at: at(2) }))
    if (number === 2) return [{ id: 21, event: "labeled", label: { name: "priority" }, created_at: at(2) }]
    if (number === 5) return ["labeled", "unlabeled"].map((event, i) => ({ id: 51 + i, event, label: { name: "drain:done" }, created_at: at(1) }))
    return []
  }
  w.api.timeline = async (_, number) => {
    if (number === 3) return [linkedIssue(9, 2)]
    if (number === 4) return [linkedIssue(10, 2, "<!-- ouro-drain-status -->")]
    return []
  }
  const result = await w.poll(2)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.pickups.map(item => [item.number, item.why]), [
    [1, "reopened"], [2, "labeled priority"], [3, "cross-reference from example/widgets#9"],
  ])
  assert.deepEqual((await w.poll(3, { peer: true })).pickups, [])
})

test("seed pagination brackets both membership passes with uncached server dates and rejects page clock regressions", async () => {
  const read = async (dates, firstPage = [], age = 0) => {
    let calls = 0
    const api = await connectGithub("maintainer", {
      login: "maintainer", spawn: () => ({ status: 0, stdout: "synthetic" }),
      fetchImpl: async (_, init) => {
        assert.equal(init.headers["Cache-Control"], "no-cache")
        const headers = { age: String(age) }
        const date = dates[calls++]
        if (date !== null) headers.date = new Date(date).toUTCString()
        if (calls === 2) headers.link = '<https://example.invalid/>; rel="next"'
        return Response.json(calls === 2 ? firstPage : [], { headers })
      },
    })
    const first = await api.seedListing(repo)
    const second = await api.seedListing(repo, first.through)
    return { first, second, calls }
  }
  const result = await read([at(1), at(2), at(3), at(4)])
  assert.equal(result.calls, 4)
  assert.equal(Date.parse(result.first.from), Date.parse(at(1)))
  assert.equal(Date.parse(result.first.through), Date.parse(at(3)))
  assert.equal(Date.parse(result.second.through), Date.parse(at(4)))
  await assert.rejects(read([null, at(2), at(3), at(4)]), { code: "drains_seed_time_unknown" })
  await assert.rejects(read([at(1), at(2), at(3), at(4)], [], 60), { code: "drains_seed_time_unknown" })
  await assert.rejects(read([at(1), at(3), at(2)]), { code: "drains_seed_time_unknown" })
  await assert.rejects(read([at(1), null]), { code: "drains_seed_time_unknown" })
  await assert.rejects(read([at(1), at(2), at(4), at(5)], [{ number: 7, updated_at: at(3), created_at: at(0) }]), { code: "drains_seed_time_unknown" })
})

function issueEndpoint() {
  const issue = { id: 707, node_id: "I_7", number: 7, state: "open", title: "Repair", body: "Original",
    created_at: at(-1), updated_at: at(0), comments: 0, labels: [], assignees: [] }
  const edits = []
  const route = `/repos/${repo}/issues`
  const fetchImpl = async (url, init) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname === "/graphql") {
      const { query, variables } = JSON.parse(init.body)
      assert.equal(variables.number, 7)
      const fields = query.split("userContentEdits")[0]
      for (const key of ["id", "title", "body", "state", "updatedAt"]) assert.match(fields, new RegExp(`\\b${key}\\b`, "u"))
      return Response.json({ data: { repository: { issue: {
        id: issue.node_id, title: issue.title, body: issue.body, state: "OPEN", updatedAt: issue.updated_at,
        userContentEdits: { nodes: edits, totalCount: edits.length, pageInfo: { hasNextPage: false } },
      } } } })
    }
    if (pathname === route) {
      const closed = { ...issue, id: 708, number: 8, state: "closed" }
      return Response.json(searchParams.get("state") === "all" ? [issue, closed] : [issue], { headers: { date: new Date(at(1)).toUTCString() } })
    }
    if (pathname === `${route}/7`) return Response.json(issue)
    assert.ok(["comments", "events", "timeline"].some(kind => pathname === `${route}/7/${kind}`))
    return Response.json([])
  }
  return { issue, edits, fetchImpl }
}

for (const busy of [false, true]) test(`shared pickup keeps the GH_TOKEN check's spend with ${busy ? "a live writer" : "an unreadable journal"}`, async () => {
  const w = await localQueue()
  const writing = Promise.withResolvers()
  const release = Promise.withResolvers()
  let writer
  if (busy) {
    await w.poll(0)
    w.set(1)
    w.beforePush = async () => { writing.resolve(); await release.promise }
    writer = w.poll(1)
    await writing.promise
  }
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", useGhToken: true, pickupJournal: w.binding }] }))
  const headers = { "x-ratelimit-remaining": "40", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(Date.parse(at(59)) / 1000) }
  const calls = []
  const poll = minute => pollDrains({ paths: w.paths, now: Date.parse(at(minute)),
    openPickup: async () => { throw new Error("journal offline") },
    connect: (account, options) => connectGithub(account, {
      ...options, env: { GH_TOKEN: "synthetic-only" }, spawn: () => assert.fail("no saved login"),
      fetchImpl: async url => { calls.push(url); return Response.json({ login: account }, { headers }) },
    }),
  })
  try {
    const stopped = await poll(1)
    assert.deepEqual(stopped.errors.map(error => error.code), busy ? [] : ["drains_pickup_journal_invalid"])
    assert.equal(stopped.calls, 1)
    assert.equal(JSON.parse(readFileSync(w.paths.state))[repo].quota.remaining, 40)
    assert.equal((await poll(2)).calls, 0)
    assert.deepEqual(calls, ["https://api.github.com/user"])
  } finally {
    release.resolve()
    await writer
  }
})

test("shared pickup checks GH_TOKEN before offering or resuming work and pushes only to the file journal", async t => {
  const w = await observers()
  const [host] = w.hosts
  const { issue, edits, fetchImpl } = issueEndpoint()
  writeFileSync(host.config, JSON.stringify({ drains: [{ repo, account: "maintainer", useGhToken: true, pickupJournal: host.binding }] }))
  Object.assign(w.env, { GH_TOKEN: "synthetic-only", GH_CONFIG_DIR: w.env.XDG_STATE_HOME, GIT_ALLOW_PROTOCOL: "file" })
  let login = "maintainer"
  const routes = []
  w.connect = (account, options) => connectGithub(account, {
    ...options, env: w.env, spawn: () => assert.fail("no saved login"),
    fetchImpl: async (url, init) => {
      const { pathname } = new URL(url)
      routes.push(pathname)
      assert.equal(init.headers.Authorization, "Bearer synthetic-only")
      if (pathname === "/user") return Response.json({ login })
      return fetchImpl(url, init)
    },
  })
  const poll = async (...args) => {
    routes.length = 0
    const out = await host.run(3, "poll", ...args)
    assert.equal(routes[0], "/user")
    assert.equal(routes.filter(route => route === "/user").length, 1)
    assert.doesNotMatch(JSON.stringify(out) + readFileSync(host.stateFile), /synthetic-only/u)
    return out
  }
  assert.deepEqual((await poll()).errors, [])
  const seeded = w.head()
  assert.notEqual(seeded, w.initialCommit)
  Object.assign(issue, { body: "Correction", updated_at: at(2) })
  edits.push({ id: "E1", editedAt: at(2), deletedAt: null, editor: { __typename: "User", login: "reader" } })
  const offered = await poll("--pickup-receipts")
  const [offer] = offered.pickups
  assert.equal(offer.number, 7)
  t.diagnostic(offered.status.find(line => line.startsWith(`issue drain ${repo} `)))
  const admitted = w.head()
  assert.notEqual(admitted, seeded)
  assert.doesNotMatch(JSON.stringify(await w.journal.read()), /synthetic-only/u)
  const resume = ["--resume", check.resume]
  for (const args of [["--pickup-receipts"], resume, ["--pickup-receipts", ...resume]]) {
    login = "other"
    const refused = await poll(...args)
    assert.deepEqual(routes, ["/user"])
    assert.deepEqual(refused.pickups, [])
    assert.equal(refused.resumed, undefined)
    assert.equal(refused.errors[0].code, "drains_gh_token_account")
    assert.match(refused.errors[0].error, /GH_TOKEN/u)
    if (args.includes("--resume") && args.includes("--pickup-receipts")) t.diagnostic(refused.errors[0].error)
    assert.equal(w.head(), admitted)
    login = "maintainer"
    const retry = await poll(...args)
    assert.deepEqual(args.includes("--resume") ? retry.resumed : retry.pickups[0], offer)
  }
})

test("shared CLI waits for a listed body edit's GraphQL evidence and explains the pickup across repository casing", async () => {
  const w = await observers()
  const [host] = w.hosts
  const { issue, edits, fetchImpl } = issueEndpoint()
  Object.assign(w.api, await connectGithub("maintainer", { login: "maintainer", spawn: () => ({ status: 0, stdout: "synthetic" }), fetchImpl }))
  assert.deepEqual((await host.poll(1)).errors, [])
  Object.assign(issue, { body: "Correction", updated_at: at(2) })
  const delayed = await host.poll(2)
  assert.deepEqual(delayed.errors.map(error => error.code), ["drains_edit_revision_changed"])
  assert.deepEqual(delayed.pickups, [])
  assert.equal(host.state().seen[8], undefined, "an unseen closed issue in a delta needs no history read")
  edits.push({ id: "E1", editedAt: at(2), deletedAt: null, editor: { __typename: "User", login: "reader" } })
  const admitted = await host.poll(3)
  assert.deepEqual(admitted.pickups.map(item => item.why), ["title or body edited"])
  const why = await host.run(4, "why", "Example/Widgets#7")
  assert.equal(why.pickup.status, "unconfirmed")
  assert.deepEqual(why.pickup.resume, ["poll", "--resume", `${repo}#7`])
  assert.equal(why.waiting, false)
})

test("shared seeding resumes 625 issues across two quota windows without absorbing new work", async t => {
  const w = await localQueue()
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo, account: "maintainer", pickupJournal: w.binding, causeOfferSeconds: 60 }] }))
  w.issues = Array.from({ length: 625 }, (_, index) => ({ number: index + 1, title: `Existing ${index}`, updated_at: at(0) }))
  const firstReads = meterWindow(w, 5000, 60)
  const first = await w.poll(0)
  const verified = Object.keys(w.current.seen).length
  const saved = JSON.parse(readFileSync(w.paths.state))[repo]
  const held = await w.poll(1)
  w.issues[0] = { ...w.issues[0], title: "Changed while waiting", updated_at: at(20) }
  w.issues[624] = { ...w.issues[624], title: "Unread title changed", updated_at: at(21) }
  w.issues[623].updated_at = at(22)
  w.issues[622] = { ...w.issues[622], body: "Automated refresh", updated_at: at(23) }
  w.issues[621] = { ...w.issues[621], body: "Reader correction", updated_at: at(24) }
  w.issues[620].updated_at = at(25)
  w.editsByIssue = { 623: [bodyEdit("B1", 23, true)], 622: [bodyEdit("H1", 24)] }
  w.commentsByIssue = {
    624: [{ id: 51, user: { login: "reader" }, body: "Unread reply", updated_at: at(22) }],
    621: [{ id: 52, user: { login: "updates[bot]" }, body: "<!-- ouro-drain-status -->", updated_at: at(25) }],
  }
  w.issues.unshift({ number: 626, title: "New during seeding", created_at: at(30), updated_at: at(30) })
  const secondReads = meterWindow(w, 5000, 121)
  const second = await w.poll(61, { peer: true })
  assert.deepEqual(first.pickups, [])
  assert.equal(first.errors[0].code, "drains_rate_limited")
  assert.ok(first.calls <= 4975)
  assert.equal(saved.seeded, false)
  assert.ok(verified > 0 && verified < 625, `verified ${verified} before pause and ${Object.keys(w.current.seen).length} after restart; ${first.calls} and ${second.calls} calls`)
  assert.ok(firstReads.has(1))
  assert.equal(saved.syncedAt, undefined)
  assert.equal(saved.lastOkAt, undefined)
  assert.equal(first.causeState[repo].lastCompleteAt, null)
  assert.deepEqual(first.causeState[repo].causes, [])
  assert.equal(held.calls, 0)
  assert.equal(w.current.seeded, true)
  assert.ok(second.calls <= 4975)
  assert.equal(second.causeState[repo].freshness, "fresh")
  assert.equal([...secondReads][0], verified + 1, "resume with an unread member, independent of listing order")
  assert.deepEqual(second.errors, [])
  assert.deepEqual(second.pickups.map(event => [event.number, event.why]).sort((a, b) => a[0] - b[0]), [
    [1, "title or body edited"], [622, "title or body edited"], [624, "comment 51 by reader"],
    [625, "title or body edited"], [626, "new issue"],
  ])
  assert.doesNotMatch(JSON.stringify(w.current), /Existing |Changed while waiting|New during seeding|Unread |Automated refresh|Reader correction/u)
  const idle = meterWindow(w, 5000, 121, true)
  const unchanged = await w.poll(62, { peer: true })
  assert.deepEqual(unchanged.pickups, [])
  assert.equal(unchanged.calls, 1)
  assert.equal(idle.size, 0)
  t.diagnostic(`Initial window: ${verified} verified in ${first.calls} calls. Next: ${second.calls} calls. Idle 304: ${unchanged.calls} call.`)
})

test("a change first verified during a second incomplete seed window survives until the third", async () => {
  const w = await localQueue()
  w.issues = [1, 2, 3].map(number => ({ number, title: "Original title", updated_at: at(0) }))
  meterWindow(w, 37, 60)
  assert.deepEqual((await w.poll(0)).pickups, [])
  assert.doesNotMatch(JSON.stringify(w.current), /Original title/u)
  w.issues[1].title = "Caught in the second window"
  w.issues[1].updated_at = at(5)
  meterWindow(w, 37, 120)
  const partial = await w.poll(61, { peer: true })
  assert.deepEqual(partial.pickups, [])
  assert.equal(w.current.seeded, false)
  assert.doesNotMatch(JSON.stringify(w.current), /Caught in the second window/u)
  meterWindow(w, 5000, 181)
  const completed = await w.poll(121)
  assert.deepEqual(completed.pickups.map(item => item.number), [2])
  assert.deepEqual((await w.poll(122)).pickups, [])
})

test("an unread issue with indistinguishable comment history cannot silently complete the baseline", async () => {
  const w = await localQueue()
  w.issues = [1, 2].map(number => ({ number, title: "Original", updated_at: at(0) }))
  w.commentsByIssue = { 2: [{ id: 41, created_at: at(0), updated_at: at(0), user: { login: "reader" }, body: "Already there" }] }
  meterWindow(w, 37, 60)
  await w.poll(0)
  w.commentsByIssue[2].push({ id: 42, created_at: at(0), updated_at: at(0), user: { login: "updates[bot]" }, body: "<!-- ouro-drain-status -->" })
  meterWindow(w, 5000, 121)
  const result = await w.poll(61)
  assert.equal(result.errors.length, 1)
  assert.deepEqual(result.pickups, [])
  assert.equal(w.current.seeded, false)
  assert.equal(JSON.parse(readFileSync(w.paths.state))[repo].syncedAt, undefined)
})

test("unread reports use creation history and hold an edited bot report without its original text", async () => {
  const w = await observers()
  const [a, b] = w.hosts
  w.issues = [1, 2, 3].map(number => ({ number, title: "Existing", updated_at: at(1) }))
  const original = { id: 41, user: { login: "checks[bot]" }, body: "Passed run #61", created_at: at(0), updated_at: at(1) }
  w.commentsByIssue = { 2: [original], 3: [original] }
  meterWindow(w, 37, 60)
  await a.poll(1)
  w.issues[1].updated_at = at(2)
  w.issues[2].updated_at = at(2)
  w.commentsByIssue[2] = [{ ...original, body: "Passed run #62", updated_at: at(2) }]
  w.commentsByIssue[3].push({ ...original, id: 42, body: "Passed run #63", created_at: at(2), updated_at: at(2) })
  meterWindow(w, 5000, 121)
  const held = await b.poll(61)
  assert.equal(held.errors[0]?.code, "drains_seed_history_unknown")
  assert.deepEqual(held.pickups, [])
  const before = await w.journal.read()
  assert.deepEqual(Object.keys(before.seedRemaining), ["2"])
  assert.equal(before.seedRemaining[2].held?.snapshot.issueId, 702)
  w.commentsByIssue[2][0].body = "<!-- ouro-drain-status -->"
  assert.deepEqual((await a.poll(62)).pickups, [])
  assert.deepEqual(await w.journal.read(), before)
  await reconcileHeld(w.journal, before, 2)
  assert.deepEqual((await a.poll(63)).pickups, [])
  assert.equal((await w.journal.read()).seeded, true)
  w.issues[1].updated_at = at(64)
  w.commentsByIssue[2].push({ id: 43, user: { login: "reader" }, body: "Another detail", updated_at: at(64) })
  assert.deepEqual((await b.poll(64)).pickups.map(item => item.why), ["comment 43 by reader"])
})

test("a deleted original reply holds only after complete reads and reconciliation cannot absorb a later reply", async () => {
  const w = await observers()
  const [a, b] = w.hosts
  w.issues = [1, 7].map(number => ({ number, title: "Existing", updated_at: at(1) }))
  w.comments = [{ id: 41, user: { login: "reader" }, body: "Original", updated_at: at(1) }]
  meterWindow(w, 37, 60)
  assert.equal((await a.poll(1)).errors[0]?.code, "drains_rate_limited")
  meterWindow(w, 5000, 121)
  const comments = w.api.comments
  w.api.comments = async () => []
  assert.equal((await b.poll(61)).errors[0]?.code, "drains_pickup_snapshot_incomplete")
  assert.equal((await w.journal.read()).seedRemaining[7].held, undefined)
  w.api.comments = comments
  w.comments = []
  w.issues[1].updated_at = at(62)
  const deleted = await b.poll(62)
  assert.equal(deleted.errors[0]?.code, "drains_seed_history_unknown")
  assert.deepEqual(deleted.pickups, [])
  const before = await w.journal.read()
  assert.deepEqual(before.seedRemaining[7].held?.snapshot.comments, {})
  w.comments = [{ id: 42, user: { login: "reader" }, body: "New detail", updated_at: at(63) }]
  w.issues[1].updated_at = at(63)
  assert.deepEqual((await a.poll(63)).pickups, [])
  assert.deepEqual(await w.journal.read(), before)
  await reconcileHeld(w.journal, before, 7)
  assert.deepEqual((await a.poll(64)).pickups.map(item => item.why), ["comment 42 by reader"])
  assert.deepEqual((await b.poll(65)).pickups, [])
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
  w.other = { login: "other", openIssues: async () => [] }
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
