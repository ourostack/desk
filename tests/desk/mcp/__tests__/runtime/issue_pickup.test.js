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
  const api = {
    login: "maintainer",
    openIssues: async () => w.issues,
    comments: async () => w.comments,
    issueEvents: async () => w.events,
    timeline: async () => [],
  }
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
  w.events = [{ event: "reopened", created_at: at(10), actor: { login: "reader" } }]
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
  const api = { login: "maintainer", openIssues: async () => issues, comments: async () => comments, issueEvents: async () => [], timeline: async () => [] }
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
