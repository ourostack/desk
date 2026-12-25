import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { createWorkJournal } from "../../../../../plugins/desk/mcp/src/factory/work-journal.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { ackWake, parseDrainConfig, pollDrains } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"

const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
const repo = "example/widgets"
const card = `issue-pickup:github.com/${repo}`
const seed = () => ({ schema: "desk.issue-pickup/1", card, seeded: false, seen: {}, issues: {} })
const at = minute => new Date(Date.UTC(2026, 11, 1, 1, minute)).toISOString().replace(".000Z", "Z")
const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).trim()

function snapshotApi(w) {
  const known = new Map()
  const comments = number => number === 7 ? w.comments : []
  const row = issue => ({ id: 700 + issue.number, node_id: `I_${issue.number}`, state: "open", created_at: at(0), body: "",
    comments: comments(issue.number).length, ...issue })
  const current = number => {
    const live = w.actual ?? w.issues.find(issue => issue.number === number)
    if (live) return row(live)
    const last = known.get(number)
    return row({ ...last, state: "closed", comments: comments(number).length,
      updated_at: comments(number).reduce((time, item) => item.updated_at > time ? item.updated_at : time, last.updated_at) })
  }
  return {
    login: "maintainer",
    openIssues: async () => w.issues.map(issue => {
      const listed = row(issue)
      known.set(issue.number, listed)
      return listed
    }),
    get: async route => ({ body: current(Number(route.split("/").at(-1))) }),
    comments: async (_, number) => comments(number).map(c => ({ created_at: c.updated_at, ...c })),
    issueEvents: async (_, number) => number === 7 ? structuredClone(w.events) : [],
    timeline: async () => [],
    editPage: async (_, number) => {
      const issue = current(number)
      const edits = w.edits ?? []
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
  const w = { issues: [], comments: [], events: [], journal, head, initialCommit, remote }
  const api = snapshotApi(w)
  w.api = api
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
      const code = await runDrainsCli({ argv: [...args, "--config", config, "--state", state], script, io, now: () => Date.parse(at(minute)), connect: async () => api })
      assert.equal(code, 0, err)
      return JSON.parse(out)
    }
    return { binding, configure, run, state: () => JSON.parse(readFileSync(state, "utf8"))[repo], poll: minute => run(minute, "poll"),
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
  w.poll = (minute, { peer, resume } = {}) => pollDrains({ paths: peer ? { ...paths, state: `${paths.state}.peer` } : paths, resume, now: Date.parse(at(minute)), openPickup, ackCommand: ["node", script],
    connect: async account => account === "other" ? w.other : api })
  return w
}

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
  w.issues.unshift({ number: 626, title: "New during seeding", updated_at: at(30) })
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
  assert.deepEqual(second.pickups.map(event => [event.number, event.why]).sort((a, b) => a[0] - b[0]), [[1, "title or body edited"], [626, "new issue"]])
  assert.doesNotMatch(JSON.stringify(w.current), /Existing |Changed while waiting|New during seeding/u)
  const idle = meterWindow(w, 5000, 121, true)
  const unchanged = await w.poll(62, { peer: true })
  assert.deepEqual(unchanged.pickups, [])
  assert.equal(unchanged.calls, 1)
  assert.equal(idle.size, 0)
  t.diagnostic(`Initial window: ${verified} verified in ${first.calls} calls. Next: ${second.calls} calls. Idle 304: ${unchanged.calls} call.`)
})

test("a poll that loses to a partial checkpoint cannot report its own complete inventory", async () => {
  const w = await localQueue()
  w.issues = [1, 2].map(number => ({ number, title: "Existing", updated_at: at(0) }))
  w.beforePush = async () => {
    delete w.beforePush
    meterWindow(w, 37, 60)
    await w.poll(0, { peer: true })
  }
  const lost = await w.poll(0)
  const saved = JSON.parse(readFileSync(w.paths.state))[repo]
  assert.equal(lost.errors[0]?.code, "drains_issues_deferred")
  assert.deepEqual(lost.pickups, [])
  assert.equal(saved.seeded, false)
  assert.equal(saved.lastOkAt, undefined)
  assert.equal(saved.syncedAt, undefined)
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
  w.issues.push({ number: 3, title: "New arrival", updated_at: at(2) })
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
  assert.equal(await w.journal.swap(checkpoint, { ...checkpoint, seedRemaining: { 1: 701 } }), true)
  const refused = await w.hosts[1].poll(61)
  assert.equal(refused.errors[0].code, "drains_pickup_journal_invalid")
  assert.deepEqual(refused.pickups, [])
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
  w.beforePush = next => {
    proposed.push(next.issues[7].owner)
    if (proposed.length < 3) throw new Error("Interrupted before the push")
  }
  for (const minute of [1, 2]) assert.deepEqual((await w.poll(minute)).pickups, [])
  w.comments[0].body = "Corrected in the same second"
  const confirmed = await w.poll(3)
  assert.equal(confirmed.pickups.length, 1)
  assert.equal(proposed[0], proposed[1])
  assert.notEqual(proposed[1], proposed[2])
  assert.deepEqual((await w.poll(4)).pickups, [])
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
  w.issues = [{ number: 8, title: "Other", updated_at: at(3) }]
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
